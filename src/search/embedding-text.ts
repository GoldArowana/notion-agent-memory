/** Static SQL column references only. Exclude whitespace-only bodies from work and coverage. */
export function hasEmbeddingText(column: string): string {
  return `length(trim(${column},char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))>0`;
}
