-- ZenConnect: trunk and call quality columns of the CDR (migration 028).
-- Runs as an api_hangup_hook with session_in_hangup_hook=true (pbx-provisioner render.py):
--   lua zc_cdr.lua leg   on the carrier leg of a call out a trunk (gateway variable): works out the
--                        trunk, final SIP code, post-dial delay and audio quality of that leg and leaves
--                        them for the calling leg in the zc_cdr hash under the calling leg's uuid
--                        (zc_a_uuid); a failed attempt (5xx, timeout) is also a zc::trunk event.
--   lua zc_cdr.lua       on the calling leg of a carrier call (the leg cdr_pg_csv writes): sets
--                        zc_trunk_id (the trunk the call used) and zc_cdr_sip/pdd/mos/jitter/loss, which cdr_pg_csv writes as trunk_id,
--                        sip_code, pdd_ms, mos, jitter_ms, loss_pct. Unknown values stay unset (NULL).
if not session then return end
local api = freeswitch.API()

local function var(n)
  local v = session:getVariable(n)
  if v == nil or v == "" then return nil end
  return v
end

local function num(n)
  return tonumber(var(n) or "")
end

-- SIP code for a leg that ended without one (no reply, cancelled...)
local CAUSE_CODE = {
  RECOVERY_ON_TIMER_EXPIRE = 408, NO_USER_RESPONSE = 408, NO_ANSWER = 480, USER_BUSY = 486,
  ORIGINATOR_CANCEL = 487, NORMAL_TEMPORARY_FAILURE = 503, DESTINATION_OUT_OF_ORDER = 503,
  NETWORK_OUT_OF_ORDER = 503, CALL_REJECTED = 403, UNALLOCATED_NUMBER = 404, NO_ROUTE_DESTINATION = 404,
  INCOMPATIBLE_DESTINATION = 488, SERVICE_UNAVAILABLE = 503,
}

-- the leg's final SIP code, post-dial delay (ms) and audio quality as received by us
local function leg_stats(outbound)
  local answered = (num("answer_uepoch") or 0) > 0
  local code
  if answered then
    code = 200
  else
    code = tonumber(var("sip_term_status") or var("sip_invite_failure_status") or "")
      or CAUSE_CODE[var("hangup_cause") or ""]
  end
  if code and (code < 100 or code > 699) then code = nil end
  local pdd
  local start = num("start_uepoch") or 0
  if outbound and start > 0 then
    local first
    for _, n in ipairs({"progress_uepoch", "progress_media_uepoch", "answer_uepoch"}) do
      local t = num(n) or 0
      if t > 0 and (first == nil or t < first) then first = t end
    end
    if first and first >= start then pdd = math.floor((first - start) / 1000) end
  end
  local mos, jitter, loss
  local packets = num("rtp_audio_in_packet_count") or 0
  if answered and packets > 0 then
    mos = num("rtp_audio_in_mos")
    if mos then mos = string.format("%.2f", math.min(5, math.max(1, mos))) end
    local var_max = num("rtp_audio_in_jitter_max_variance")
    if var_max and var_max >= 0 then jitter = string.format("%.2f", math.min(999999.99, math.sqrt(var_max))) end
    local flaws = num("rtp_audio_in_flaw_total") or 0
    loss = string.format("%.2f", math.min(100, 100 * flaws / (packets + flaws)))
  end
  return code, pdd, mos, jitter, loss
end

local function s(v) if v == nil then return "" end return tostring(v) end

local function set(n, v)
  if v ~= nil and v ~= "" then session:setVariable(n, tostring(v)) end
end

if argv[1] == "leg" then
  local trunk = var("zc_leg_trunk") or var("zc_trunk_id")
  local code, pdd, mos, jitter, loss = leg_stats(true)
  local a = var("zc_a_uuid")
  if var("zc_dial") == "true" then
    -- call.cmd.dial: the carrier leg is the call's own leg (the one cdr_pg_csv writes)
    set("zc_trunk_id", trunk)
    set("zc_cdr_sip", code)
    set("zc_cdr_pdd", pdd)
    set("zc_cdr_mos", mos)
    set("zc_cdr_jitter", jitter)
    set("zc_cdr_loss", loss)
  elseif a and trunk and a:match("^[0-9a-fA-F-]+$") then
    api:execute("hash", "insert/zc_cdr/" .. a .. "/" .. table.concat({trunk, s(code), s(pdd), s(mos), s(jitter), s(loss)}, ","))
  end
  -- a failed attempt on the trunk (5xx, no reply): pbx-control writes it to trunk_events
  if trunk and code and (code >= 500 or code == 408) then
    local e = freeswitch.Event("CUSTOM", "zc::trunk")
    e:addHeader("zc_kind", "call_failed")
    e:addHeader("zc_trunk", trunk)
    e:addHeader("zc_direction", "outbound")
    e:addHeader("zc_sip_code", tostring(code))
    e:addHeader("zc_cause", var("hangup_cause") or "")
    e:fire()
  end
  return
end

local dir = var("zc_dir")
if dir == "inbound" then
  -- the calling leg is the carrier's leg: its own reply and audio
  local code, _, mos, jitter, loss = leg_stats(false)
  set("zc_trunk_id", var("zc_trunk_id"))
  set("zc_cdr_sip", code)
  set("zc_cdr_mos", mos)
  set("zc_cdr_jitter", jitter)
  set("zc_cdr_loss", loss)
elseif dir == "outbound" then
  local uuid = var("uuid")
  local got
  -- the carrier leg's hook may still be running (both legs hang up together): wait a little
  if uuid and (var("originate_disposition") or var("last_bridge_to")) then
    for _ = 1, 15 do
      local r = api:execute("hash", "select/zc_cdr/" .. uuid)
      if r and r ~= "" and not r:match("^%-ERR") then got = r break end
      freeswitch.msleep(20)
    end
    if got then api:execute("hash", "delete/zc_cdr/" .. uuid) end
  end
  if got then
    local f = {}
    for x in (got .. ","):gmatch("([^,]*),") do f[#f + 1] = x end
    set("zc_trunk_id", f[1])
    set("zc_cdr_sip", f[2])
    set("zc_cdr_pdd", f[3])
    set("zc_cdr_mos", f[4])
    set("zc_cdr_jitter", f[5])
    set("zc_cdr_loss", f[6])
  else
    set("zc_trunk_id", var("zc_trunk_id"))
  end
end
