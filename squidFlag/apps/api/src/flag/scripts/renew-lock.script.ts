export const RENEW_LOCK_SCRIPT = `
  local current = redis.call('GET', KEYS[1])
  if current == ARGV[1] then
    redis.call('EXPIRE', KEYS[1], 300)
    return 1
  else
    return 0
  end
`;
