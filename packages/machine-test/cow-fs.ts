import {
	BaseFilesystem,
	ERRNO_CODES,
	type FsStats,
} from "npm:@electric-sql/pglite@0.5.17/basefs";

const DIR = 0o040000;
const FILE = 0o100000;
const BLOCK = 8192;
type Node = {
	ino: number;
	mode: number;
	size: number;
	mtime: number;
	blocks: Map<number, Uint8Array>;
};

class FsError extends Error {
	readonly code: number;
	constructor(code: keyof typeof ERRNO_CODES, path: string) {
		super(`${code}: ${path}`);
		this.code = ERRNO_CODES[code];
	}
}

// A frozen node and its blocks are never mutated. Forking copies only the
// directory map; a branch copies a file's block index on its first write.
export class CowFS extends BaseFilesystem {
	#nodes = new Map<string, Node>();
	#owned = new WeakSet<Node>();
	#fds = new Map<number, Node>();
	#nextFd = 1;
	#nextIno = 1;
	#copiedBytes = 0;

	constructor() {
		super("memory://");
		this.#nodes.set("/", this.#new(DIR | 0o700));
	}

	fork(): CowFS {
		const child = new CowFS();
		child.#nodes = new Map(this.#nodes);
		child.#nextIno = this.#nextIno;
		child.#owned = new WeakSet();
		this.#owned = new WeakSet();
		return child;
	}

	get stats() {
		return {
			files: this.#nodes.size,
			logicalBytes: [...this.#nodes.values()].reduce(
				(sum, n) => sum + n.size,
				0,
			),
			copiedBytes: this.#copiedBytes,
		};
	}

	#new(mode: number): Node {
		const node = {
			ino: this.#nextIno++,
			mode,
			size: 0,
			mtime: Date.now(),
			blocks: new Map<number, Uint8Array>(),
		};
		this.#owned.add(node);
		return node;
	}

	#norm(path: string): string {
		const parts: string[] = [];
		for (const part of path.split("/")) {
			if (!part || part === ".") continue;
			if (part === "..") parts.pop();
			else parts.push(part);
		}
		return "/" + parts.join("/");
	}

	#parent(path: string) {
		return path.slice(0, path.lastIndexOf("/")) || "/";
	}
	#node(path: string): Node {
		const node = this.#nodes.get(this.#norm(path));
		if (!node) throw new FsError("ENOENT", path);
		return node;
	}
	#file(node: Node): Node {
		if (node.mode & DIR) throw new FsError("EISDIR", String(node.ino));
		return node;
	}
	#dir(path: string): Node {
		const node = this.#node(path);
		if (!(node.mode & DIR)) throw new FsError("ENOTDIR", path);
		return node;
	}
	#fd(fd: number): Node {
		const node = this.#fds.get(fd);
		if (!node) throw new FsError("EBADF", String(fd));
		return node;
	}
	#edit(node: Node): Node {
		if (this.#owned.has(node)) return node;
		const copy = { ...node, blocks: new Map(node.blocks) };
		for (const [path, value] of this.#nodes) {
			if (value === node) this.#nodes.set(path, copy);
		}
		for (const [fd, value] of this.#fds) {
			if (value === node) this.#fds.set(fd, copy);
		}
		this.#owned.add(copy);
		return copy;
	}
	#stat(node: Node): FsStats {
		return {
			dev: 0,
			ino: node.ino,
			mode: node.mode,
			nlink: 1,
			uid: 0,
			gid: 0,
			rdev: 0,
			size: node.size,
			blksize: BLOCK,
			blocks: Math.ceil(node.size / 512),
			atime: node.mtime,
			mtime: node.mtime,
			ctime: node.mtime,
		};
	}
	lstat(path: string) {
		return this.#stat(this.#node(path));
	}
	fstat(fd: number) {
		return this.#stat(this.#fd(fd));
	}
	chmod(path: string, mode: number) {
		const node = this.#edit(this.#node(path));
		node.mode = (node.mode & 0o170000) | (mode & 0o7777);
	}
	utimes(path: string, _atime: number, mtime: number) {
		this.#edit(this.#node(path)).mtime = mtime;
	}

	mkdir(path: string, options?: { recursive?: boolean; mode?: number }) {
		const key = this.#norm(path);
		if (this.#nodes.has(key)) {
			if (options?.recursive) {
				this.#dir(key);
				return;
			}
			throw new FsError("EEXIST", key);
		}
		const parent = this.#parent(key);
		if (options?.recursive && !this.#nodes.has(parent)) {
			this.mkdir(parent, options);
		}
		this.#dir(parent);
		this.#nodes.set(key, this.#new(DIR | (options?.mode ?? 0o700)));
	}
	readdir(path: string) {
		const key = this.#norm(path);
		this.#dir(key);
		const prefix = key === "/" ? "/" : key + "/";
		return [...this.#nodes.keys()].filter((p) =>
			p !== key && p.startsWith(prefix) && !p.slice(prefix.length).includes("/")
		).map((p) => p.slice(prefix.length));
	}
	open(path: string, _flags?: string, _mode?: number) {
		const fd = this.#nextFd++;
		this.#fds.set(fd, this.#file(this.#node(path)));
		return fd;
	}
	close(fd: number) {
		this.#fd(fd);
		this.#fds.delete(fd);
	}
	unlink(path: string) {
		this.#file(this.#node(path));
		this.#nodes.delete(this.#norm(path));
	}
	rmdir(path: string) {
		this.#dir(path);
		if (this.readdir(path).length) throw new FsError("ENOTEMPTY", path);
		this.#nodes.delete(this.#norm(path));
	}
	rename(oldPath: string, newPath: string) {
		const from = this.#norm(oldPath), to = this.#norm(newPath);
		const node = this.#node(from);
		if (from === to) return;
		if (to.startsWith(from + "/")) throw new FsError("EINVAL", to);
		this.#dir(this.#parent(to));
		const existing = this.#nodes.get(to);
		if (existing) {
			if (Boolean(existing.mode & DIR) !== Boolean(node.mode & DIR)) {
				throw new FsError(existing.mode & DIR ? "EISDIR" : "ENOTDIR", to);
			}
			if (existing.mode & DIR && this.readdir(to).length) {
				throw new FsError("ENOTEMPTY", to);
			}
			this.#nodes.delete(to);
		}
		for (const [key, value] of [...this.#nodes]) {
			if (key === from || key.startsWith(from + "/")) {
				this.#nodes.delete(key);
				this.#nodes.set(to + key.slice(from.length), value);
			}
		}
	}

	#resize(node: Node, size: number) {
		if (!Number.isSafeInteger(size) || size < 0) {
			throw new FsError("EINVAL", String(size));
		}
		node = this.#edit(this.#file(node));
		if (size < node.size) {
			for (const index of node.blocks.keys()) {
				if (index * BLOCK >= size) node.blocks.delete(index);
			}
			const index = Math.floor(size / BLOCK), tail = size % BLOCK;
			if (tail && node.blocks.has(index)) {
				node.blocks.set(index, node.blocks.get(index)!.slice(0, tail));
				this.#copiedBytes += node.blocks.get(index)!.length;
			}
		}
		node.size = size;
		node.mtime = Date.now();
	}
	truncate(path: string, len = 0) {
		this.#resize(this.#node(path), len);
	}

	read(
		fd: number,
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	): number {
		const node = this.#file(this.#fd(fd));
		const size = Math.max(0, Math.min(length, node.size - position));
		const dst = buffer.subarray(offset, offset + size);
		dst.fill(0);
		for (let done = 0; done < size;) {
			const at = position + done,
				index = Math.floor(at / BLOCK),
				within = at % BLOCK;
			const count = Math.min(BLOCK - within, size - done);
			const bytes = node.blocks.get(index);
			if (bytes && within < bytes.length) {
				dst.set(
					bytes.subarray(within, Math.min(within + count, bytes.length)),
					done,
				);
			}
			done += count;
		}
		return size;
	}
	#write(node: Node, bytes: Uint8Array, position: number) {
		node = this.#edit(this.#file(node));
		for (let done = 0; done < bytes.length;) {
			const at = position + done,
				index = Math.floor(at / BLOCK),
				within = at % BLOCK;
			const count = Math.min(BLOCK - within, bytes.length - done);
			const old = node.blocks.get(index);
			const block = new Uint8Array(Math.max(old?.length ?? 0, within + count));
			if (old) block.set(old);
			block.set(bytes.subarray(done, done + count), within);
			node.blocks.set(index, block);
			this.#copiedBytes += block.length;
			done += count;
		}
		node.size = Math.max(node.size, position + bytes.length);
		node.mtime = Date.now();
	}
	writeFile(
		path: string,
		data: string | Uint8Array,
		options?: { encoding?: string; mode?: number; flag?: string },
	) {
		const key = this.#norm(path);
		this.#dir(this.#parent(key));
		if (this.#nodes.has(key)) this.#resize(this.#node(key), 0);
		else this.#nodes.set(key, this.#new(FILE | (options?.mode ?? 0o600)));
		this.#write(
			this.#node(key),
			typeof data === "string" ? new TextEncoder().encode(data) : data,
			0,
		);
	}
	write(
		fd: number,
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	) {
		// PGlite's BaseFilesystem bridge passes the Wasm ArrayBuffer here.
		const bytes = ArrayBuffer.isView(buffer)
			? buffer.subarray(offset, offset + length)
			: new Uint8Array(buffer, offset, length);
		this.#write(this.#fd(fd), bytes, position);
		return length;
	}
}
