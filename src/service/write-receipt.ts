export function replayResult<T>(operation: {
  state: 'pending' | 'failed' | 'completed';
  result_json: string | null;
}): T {
  if (operation.state === 'pending')
    throw new Error('Operation is pending; verify the remote outcome before retrying');
  if (!operation.result_json) throw new Error('Operation is missing its recorded result');
  const result = JSON.parse(operation.result_json);
  if (operation.state === 'failed') throw new Error(result.message);
  return result as T;
}
