export const POINTER_WATERMARK_SCRIPT = `
  local pointerKey = KEYS[1]
  local watermarkKey = KEYS[2]
  local canonicalVersion = tonumber(ARGV[1])
  local canonicalStorageKey = ARGV[2]

  if not canonicalVersion or canonicalVersion < 1 or canonicalVersion ~= math.floor(canonicalVersion) then
    return {-1, "invalid canonicalVersion"}
  end

  if not canonicalStorageKey or canonicalStorageKey == '' then
    return {-1, "invalid canonicalStorageKey"}
  end

  redis.call('SET', pointerKey, canonicalStorageKey, 'EX', 1800)
  redis.call('SET', watermarkKey, tostring(canonicalVersion), 'EX', 86400)

  return {0, "synced"}
`;
