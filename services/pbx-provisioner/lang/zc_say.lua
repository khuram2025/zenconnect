-- The words of FreeSWITCH's voicemail in Arabic. lang/ar.xml sends every voicemail phrase here as
--   zc_say.lua tz=<time zone, or nothing> <phrase> <value>
-- and plays the answer: one file_string:// of recorded prompts (sounds/ar/voicemail and sounds/ar/num). Arabic puts
-- the units before the tens and counts two messages with a word of their own, which FreeSWITCH's "say" cannot do.
local tz, phrase, value = argv[1]:match("^tz=([%w_+/-]*)$") or "", argv[2], argv[3] or ""
local ROOT = (argv[4] or "/etc/freeswitch/zen/sounds/ar") .. "/"
local out = {}
local function vm(name) out[#out + 1] = ROOT .. "voicemail/" .. name .. ".wav" end
local function pause() out[#out + 1] = "silence_stream://250" end
local function number(n) if n >= 0 and n <= 100 then out[#out + 1] = ROOT .. "num/" .. n .. ".wav" end end
-- a key or a telephone number, one character after the other
local function spelled(s)
    for c in s:gmatch(".") do
        if c:match("%d") then number(tonumber(c)) elseif c == "#" then vm("pound") elseif c == "*" then vm("star")
        elseif c == "+" then vm("plus") end
    end
end
-- "to listen, press 1", for each key the phrase sends
local function keys(names)
    local i = 0
    for key in value:gmatch("[^:]+") do
        i = i + 1
        if names[i] then vm(names[i]); spelled(key); pause() end
    end
end
local function clock(epoch)
    local f = function(e)
        local s
        if tz ~= "" and freeswitch then
            s = freeswitch.API():executeString("strftime_tz " .. tz .. " " .. e .. "|%Y-%m-%d-%H-%M-%w")
        end
        if not s or not s:match("^%d+%-%d+%-%d+%-%d+%-%d+%-%d") then s = os.date("%Y-%m-%d-%H-%M-%w", e) end
        local y, mo, d, h, mi, w = s:match("^(%d+)%-(%d+)%-(%d+)%-(%d+)%-(%d+)%-(%d)")
        return { day = y .. mo .. d, month = tonumber(mo), date = tonumber(d), hour = tonumber(h), min = tonumber(mi), week = tonumber(w) }
    end
    local now, t = os.time(), f(epoch)
    if t.day == f(now).day then vm("today")
    elseif t.day == f(now - 86400).day then vm("yesterday")
    elseif epoch < now and now - epoch < 6 * 86400 then vm("weekday-" .. t.week)
    else vm("on-date"); number(t.date); vm("month-" .. t.month) end
    vm("hour-" .. ((t.hour + 11) % 12 + 1))
    if t.min > 0 then vm("minute-" .. t.min) end
    vm(t.hour < 12 and "am" or "pm")
end

local say = {
    voicemail_enter_id = function() vm("enter-id"); spelled(value) end,
    voicemail_enter_pass = function() vm("enter-pin"); spelled(value) end,
    voicemail_message_count = function()
        local n, kind = value:match("^(%d+):([a-z-]+)$")
        n = tonumber(n)
        if n == 0 then vm("none-" .. kind) elseif n == 1 then vm("one-" .. kind) elseif n == 2 then vm("two-" .. kind)
        elseif n <= 100 then
            vm("you-have"); number(n)
            local r = n % 100
            vm(((r >= 3 and r <= 10) and "few-" or "many-") .. kind)
        else vm("over-hundred") end
    end,
    voicemail_menu = function() keys({ "listen-new", "listen-saved", "options", "exit" }) end,
    voicemail_config_menu = function() keys({ "record-greeting", "choose-greeting", "record-name", "change-pin", "main-menu" }) end,
    voicemail_record_file_check = function() keys({ "listen-recording", "save-recording", "record-again" }) end,
    voicemail_record_urgent_check = function() keys({ "mark-urgent", "continue" }) end,
    voicemail_forward_prepend = function() keys({ "add-intro", "send-now" }) end,
    voicemail_forward_message_enter_extension = function() vm("forward-to"); spelled(value) end,
    voicemail_listen_file_check = function()
        -- the seventh field is the mailbox's e-mail address; without one there is no "send by e-mail"
        local email = value:match("^[^:]:[^:]:[^:]:[^:]:[^:]:[^:]:.+$")
        keys({ "listen-recording", "save-recording", "delete-recording", email and "to-email" or false, "call-back", "forward" })
    end,
    voicemail_greeting_selected = function() vm("greeting-number"); number(tonumber(value) or -1); vm("selected") end,
    voicemail_play_greeting = function() vm("person-at"); spelled(value); vm("not-available") end,
    voicemail_say_number = function() number(tonumber(value) or -1) end,
    voicemail_say_message_number = function()
        local kind, n = value:match("^([a-z]+):(%d+)$")
        vm("number-" .. kind); number(tonumber(n))
    end,
    voicemail_say_phone_number = function()
        if value:match("^%+?%d+$") and not value:match("^000") then vm("from"); spelled(value) else vm("from-hidden") end
        pause()
    end,
    voicemail_say_name = function() spelled(value) end,
    voicemail_ack = function() vm("ack-" .. value) end,
    voicemail_say_date = function() clock(tonumber(value)) end,
}
-- phrases that are one recording
for name, file in pairs({
    voicemail_fail_auth = "wrong-pin", voicemail_change_pass_success = "pin-changed", voicemail_change_pass_fail = "pin-not-valid",
    voicemail_goodbye = "goodbye", voicemail_abort = "too-many-tries", voicemail_record_name = "say-name",
    voicemail_invalid_extension = "no-such-extension", voicemail_choose_greeting = "which-greeting",
    voicemail_choose_greeting_fail = "wrong-choice", voicemail_record_greeting = "say-greeting",
    voicemail_record_message = "leave-message", voicemail_disk_quota_exceeded = "mailbox-full",
}) do say[name] = function() vm(file) end end

if say[phrase] then say[phrase]() end
stream:write(#out > 0 and "file_string://" .. table.concat(out, "!") or "silence_stream://20")
