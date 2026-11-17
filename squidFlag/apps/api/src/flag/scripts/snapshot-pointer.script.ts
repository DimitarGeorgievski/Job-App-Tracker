export const POINTER_WATERMARK_SCRIPT = `
  local pointerKey = KEYS[1]
  local watermarkKey = KEYS[2]
  local storageKey = ARGV[1]
  local incomingVersion = tonumber(ARGV[2])

  if not storageKey or storageKey == '' or
     not incomingVersion or
     incomingVersion < 1 or
     incomingVersion ~= math.floor(incomingVersion) then
    return {3, 0}
  end

  local currentPointer = redis.call('GET', pointerKey)
  local currentWatermark = redis.call('GET', watermarkKey)

  if currentPointer == false and currentWatermark == false then
    redis.call('SET', pointerKey, storageKey, 'EX', 1800)
    redis.call('SET', watermarkKey, incomingVersion)
    return {0, incomingVersion}
  end

  if currentWatermark == false then
    return {3, 0}
  end

  local watermark = tonumber(currentWatermark)

  if not watermark or
     watermark < 1 or
     watermark ~= math.floor(watermark) then
    return {3, 0}
  end

  if currentPointer == false then
    if incomingVersion <= watermark then
      return {2, watermark}
    end

    redis.call('SET', pointerKey, storageKey, 'EX', 1800)
    redis.call('SET', watermarkKey, incomingVersion)
    return {0, incomingVersion}
  end

  if currentPointer == '' then
    return {3, 0}
  end

  if incomingVersion <= watermark then
    return {2, watermark}
  end

  redis.call('SET', pointerKey, storageKey, 'EX', 1800)
  redis.call('SET', watermarkKey, incomingVersion)

  return {0, incomingVersion}
`;
