import { readFileSync } from 'node:fs';
import { endianness } from 'node:os';

/** Each hot matrix owns one buffer for its normalized rows, query and scores. */
interface PackedVectors {
  values: Float32Array;
  stride: number;
  scores?: (query: Float32Array) => Float64Array;
}

let kernel: WebAssembly.Module | undefined;
export function allocatePackedVectors(
  count: number,
  dimensions: number,
  maxBytes: number,
): PackedVectors {
  const stride = Math.ceil(dimensions / 8) * 8;
  const queryOffset = count * stride * 4;
  const scoreOffset = queryOffset + stride * 4;
  const pages = Math.ceil((scoreOffset + count * 8) / 65536);
  if (
    count * dimensions >= 32_768 &&
    pages * 65536 <= maxBytes &&
    endianness() === 'LE' &&
    typeof WebAssembly !== 'undefined'
  ) {
    try {
      kernel ??= new WebAssembly.Module(
        readFileSync(new URL('./dot-kernel.wasm', import.meta.url)),
      );
      const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
      const { dots } = new WebAssembly.Instance(kernel, { host: { memory } }).exports as {
        dots: (queryOffset: number, scoreOffset: number, count: number) => void;
      };
      const values = new Float32Array(memory.buffer, 0, count * stride);
      const input = new Float32Array(memory.buffer, queryOffset, dimensions);
      const result = new Float64Array(memory.buffer, scoreOffset, count);
      return {
        values,
        stride,
        scores(query) {
          input.set(query);
          dots(queryOffset, scoreOffset, count);
          return result;
        },
      };
    } catch (error) {
      // V8 can disable dynamic WASM compilation, or the host may lack SIMD/memory.
      if (!(
        error instanceof WebAssembly.CompileError ||
        error instanceof WebAssembly.LinkError ||
        error instanceof RangeError
      ))
        throw error;
    }
  }
  return { values: new Float32Array(count * dimensions), stride: dimensions };
}

/** The same eight independent sums as the SIMD kernel, including short and unpadded rows. */
export function dotProduct(values: Float32Array, offset: number, query: Float32Array): number {
  function lane(start: number): number {
    let sum = 0;
    for (let j = start; j < query.length; j += 8) sum += values[offset + j]! * query[j]!;
    return sum;
  }
  const even = lane(0) + lane(2) + (lane(4) + lane(6));
  const odd = lane(1) + lane(3) + (lane(5) + lane(7));
  return even + odd;
}
