-- Pairs of byte strings within Levenshtein distance 2, by Ukkonen's band: the
-- five diagonals around the main one, held in scalars.

def inf : i32 = 3

def distance (bytes: []u8) (oa: i64) (la: i64) (ob: i64) (lb: i64) : i32 =
  if i64.abs (la - lb) > 2 then inf
  else
    let cell (i: i64) (d: i64) (diag: i32) (up: i32) (left: i32) : i32 =
      let j = i + d
      in if j < 0 || j > lb then inf
         else if j == 0 then i32.min inf (i32.i64 i)
         else i32.min inf (i32.min (diag + (if bytes[oa + i - 1] == bytes[ob + j - 1] then 0 else 1))
                                   (i32.min (up + 1) (left + 1)))
    let row0 = (inf, inf, 0, if lb >= 1 then 1 else inf, if lb >= 2 then 2 else inf)
    let ((p0, p1, p2, p3, p4), over, _) =
      loop ((p0, p1, p2, p3, p4), over, i) = (row0, false, 1) while i <= la && !over do
        let c0 = cell i (-2) p0 p1 inf
        let c1 = cell i (-1) p1 p2 c0
        let c2 = cell i 0 p2 p3 c1
        let c3 = cell i 1 p3 p4 c2
        let c4 = cell i 2 p4 inf c3
        in ((c0, c1, c2, c3, c4), i32.min c0 (i32.min c1 (i32.min c2 (i32.min c3 c4))) > 2, i + 1)
    in if over then inf
       else match lb - la
            case -2 -> p0
            case -1 -> p1
            case 0 -> p2
            case 1 -> p3
            case _ -> p4

-- Rows lo .. lo+rows-1 of the upper triangle of the pair matrix, as flat
-- (i, j, distance) triples, so that jobs can split the matrix between them.
entry near_block [n] (bytes: []u8) (offsets: [n]i64) (lengths: [n]i64) (lo: i64) (rows: i64) : []i32 =
  let ds = flatten (tabulate_2d rows n (\r j ->
             let i = lo + r
             in if i < n && j > i
                then distance bytes offsets[i] lengths[i] offsets[j] lengths[j]
                else inf))
  let idx = filter (\k -> ds[k] <= 2) (indices ds)
  in flatten (map (\k -> [i32.i64 (lo + k / n), i32.i64 (k % n), ds[k]]) idx)

-- ==
-- entry: near_block
-- input { [98u8,101u8,97u8,114u8, 112u8,101u8,97u8,114u8, 122u8,101u8,98u8,114u8,97u8] [0i64,4i64,8i64] [4i64,4i64,5i64] 0i64 3i64 }
-- output { [0, 1, 1] }
-- input { [97u8,98u8,99u8, 97u8,99u8, 120u8,97u8,98u8,99u8,121u8] [0i64,3i64,5i64] [3i64,2i64,5i64] 0i64 3i64 }
-- output { [0, 1, 1, 0, 2, 2] }
-- input { [97u8,98u8,99u8, 97u8,99u8, 120u8,97u8,98u8,99u8,121u8] [0i64,3i64,5i64] [3i64,2i64,5i64] 1i64 2i64 }
-- output { empty([0]i32) }
