-- Admission check for one FreeSWITCH domain. No mailbox playback goes through this script.
local domain, box, limit = argv[1], argv[2], tonumber(argv[3])
local function refuse(reason)
    freeswitch.consoleLog("WARNING", "Voicemail deposit refused: " .. reason .. "\n")
    if session:ready() then session:hangup("NORMAL_TEMPORARY_FAILURE") end
end
if not domain or not domain:match("^[A-Za-z0-9][A-Za-z0-9%.%-]*$") or #domain > 253
   or not box or not box:match("^%d%d%d%d?%d?%d?$") or not limit or limit < 10000000 or limit > 1e13 then
    return refuse("invalid policy or destination")
end
-- Count apparent bytes across all boxes. An absent domain is normal before its first deposit.
local root = "/var/lib/freeswitch/storage/voicemail"
local path = root .. "/default/" .. domain
local pipe = io.popen("cd " .. root .. " && test ! -L " .. path ..
    " && { if test -e " .. path .. "; then /usr/bin/du -sb " .. path .. "; else echo 0; fi; }", "r")
if not pipe then return refuse("cannot measure usage") end
local used = tonumber((pipe:read("*l") or ""):match("^(%d+)") or "")
local ok = pipe:close()
if not ok or not used then return refuse("usage unknown") end
-- Allow for a 300 second 8 kHz linear WAV and metadata. Concurrent callers can overlap.
if used + 4804096 > limit then return refuse("shared storage limit") end
if session:ready() then session:execute("voicemail", "default " .. domain .. " " .. box) end
