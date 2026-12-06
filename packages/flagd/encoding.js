import { TextEncoder as Encoder, TextDecoder as Decoder } from "text-encoding-utf-8";
export const TextEncoder = globalThis.TextEncoder ?? Encoder;
export const TextDecoder = globalThis.TextDecoder ?? Decoder;
