-- Use a mock channel and pipe. The script under test never places calls or writes files.
freeswitch = {consoleLog=function() end}
local original = io.popen
local function check(usage, expected, dom, box, status)
    local result
    session = {
        ready = function() return true end,
        hangup = function(_, cause) result = cause end,
        execute = function(_, name, args) result = name .. " " .. args end
    }
    argv = {dom or "example.invalid", box or "1004", "5000000000"}
    io.popen = function(cmd)
        assert(not dom and not box)
        assert(cmd:find("/default/example.invalid", 1, true))
        return {read=function() return usage end, close=function() return status ~= false end}
    end
    dofile(arg[1])
    assert(result == expected, tostring(result))
end
local deny = "NORMAL_TEMPORARY_FAILURE"
local allow = "voicemail default example.invalid 1004"
check("0", allow)
check("4995195904\tpath", allow)
check("4995195905\tpath", deny)
check("5000000000", deny)
check(nil, deny)
check("0", deny, nil, nil, false)
check("0", deny, "../test")
check("0", deny, "x;id")
check("0", deny, nil, "10**")
io.popen = original
