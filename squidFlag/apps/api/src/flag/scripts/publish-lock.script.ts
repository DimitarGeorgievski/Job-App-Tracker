export const LOCK_ACQUIRE_SCRIPT = `
  local result = redis.call('set', KEYS[1], ARGV[1], 'NX', 'EX', ARGV[2])
  return result
`;

export const LOCK_RELEASE_SCRIPT = `
  local token = redis.call('GET', KEYS[1])
  if token == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  else
    return 0
  end
`;
