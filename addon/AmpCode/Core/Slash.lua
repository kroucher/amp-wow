-- Slash commands, key bindings and the addon compartment entry.

local _, ns = ...

BINDING_HEADER_AMPCODE = "Amp"
BINDING_NAME_AMPCODE_TOGGLE = "Open or close Amp"
BINDING_NAME_AMPCODE_NEW = "Start a new thread"
BINDING_NAME_AMPCODE_TALK = "Push to talk (dictation)"
BINDING_NAME_AMPCODE_READ = "Read the latest reply aloud"
BINDING_NAME_AMPCODE_HUSH = "Stop reading aloud"

function AmpCode_Binding(action, keystate)
	if action == "toggle" then
		ns.Launcher:Open()
	elseif action == "new" then
		ns.Main:StartNewThread()
	elseif action == "talk" then
		if keystate == "down" and not ns.Main.dictating then
			ns.Main:ToggleDictation()
		elseif keystate == "up" and ns.Main.dictating then
			ns.Main:ToggleDictation()
		end
	elseif action == "read" then
		local id = ns.viewId
		if not id then
			-- The first thread the list shows, not a subagent it leaves under its parent.
			for _, t in ipairs(ns.Store.data.threads) do
				if ns.Store.Listed(t) then id = t.id break end
			end
		end
		local t = ns.Store:Thread(id)
		if id then ns.Speak(t and (t.last or t.title) or "", id, "last") end
	elseif action == "hush" then
		ns.Hush()
	end
end

function AmpCode_OnAddonCompartmentClick(_, button)
	if button == "RightButton" then
		ns.Main:Open()
		ns.Main:ShowPage("settings")
	else
		ns.Main:Toggle()
	end
end

function AmpCode_OnAddonCompartmentEnter(_, menuButtonFrame)
	GameTooltip:SetOwner(menuButtonFrame, "ANCHOR_LEFT")
	GameTooltip:SetText("Amp", 1, 0.82, 0)
	local active = ns.Store:Active()
	GameTooltip:AddLine(#active > 0 and (#active .. " active thread" .. (#active == 1 and "" or "s")) or "Nothing running", 1, 1, 1)
	GameTooltip:AddLine("Click to open, right-click for settings", 0.6, 0.6, 0.6)
	GameTooltip:Show()
end

function AmpCode_OnAddonCompartmentLeave()
	GameTooltip:Hide()
end

-- Step-by-step check of everything between the game and Amp.
function ns.SelfTest()
	local T = ns.Transport
	local b = ns.Store.data.bridge or {}
	-- The game font has no check/cross characters; use the game's own icons.
	local ok, bad = CreateAtlasMarkup("common-icon-checkmark", 14, 14), CreateAtlasMarkup("common-icon-redx", 14, 14)
	local function line(pass, text, fix)
		ns.Print((pass and ok or bad) .. " " .. text .. ((not pass and fix) and ns.ChatColor("grey", " — " .. fix) or ""))
	end
	ns.Print("|c" .. ns.COLORS.gold .. "Self-test|r")
	line(T.slotCount > 0, string.format("live-update files: %d found", T.slotCount), "run amp-wow install, then fully restart the game")
	T:SelfTest(function(result)
		line(result == "ok", "update bells: " .. result .. (result == "ok" and (" (" .. tostring(T.channel) .. " channel)") or ""),
			"turn game sound on; the addon falls back to slower polling until then")
	end)
	local age = T.bridgeNow and (time() - T.bridgeNow) or nil
	line(age ~= nil and age < 300, "bridge: " .. (b.version and ("amp-wow " .. b.version) or "not heard from") .. (age and string.format(", last update %ds ago", age) or ""),
		"check `amp-wow status` on your desktop")
	line(b.t3 == "connected", "Amp on this computer: " .. tostring(b.t3), b.t3err)
	for _, e in ipairs(b.envs or {}) do
		if not e["local"] then line(e.state == "connected", "Amp on " .. e.label .. ": " .. tostring(e.state), "check that machine is on and reachable") end
	end
	line(T:SlotsLeft() > 40, string.format("live updates left: %d of %d", T:SlotsLeft(), T.slotCount), "/reload to free a fresh set")
	local errs = ns.db.errors or {}
	line(#errs == 0, string.format("addon errors recorded: %d", #errs), "/amp errors to see them")
	-- Round trip: show the strip and time the bridge's acknowledgement.
	T:Touch()
	local seq, started = T.stripSeq, GetTime()
	local ticker
	ticker = C_Timer.NewTicker(0.1, function()
		local elapsed = GetTime() - started
		if T.ackedSeq >= seq then
			ticker:Cancel()
			line(true, string.format("round trip to the bridge: %.1fs", elapsed))
		elseif elapsed > 8 then
			ticker:Cancel()
			line(false, "round trip to the bridge: no answer in 8s",
				"is the game window visible on screen? `amp-wow status --log` shows what the bridge sees")
		end
	end)
end

local function Status()
	local T = ns.Transport
	local b = ns.Store.data.bridge or {}
	ns.Print(string.format("link %s · Amp %s · %d threads · live updates left %d/%d · signals %s · queued %d",
		T:BridgeState(), b.t3 or "?", #ns.Store.data.threads, T:SlotsLeft(), T.slotCount, T.signals .. " (" .. tostring(T.channel) .. ", " .. tostring(T.selfTests or 0) .. " tests)", #T.queue))
end

SLASH_AMPCODE1 = "/amp"
SLASH_AMPCODE2 = "/ampcode"
SlashCmdList.AMPCODE = function(msg)
	msg = strtrim(msg or "")
	local cmd, rest = msg:match("^(%S*)%s*(.-)$")
	cmd = (cmd or ""):lower()
	if cmd == "" then
		ns.Main:Toggle()
	elseif cmd == "new" then
		ns.Main:StartNewThread()
		if rest ~= "" then ns.Main.composer:SetText(rest) end
	elseif cmd == "settings" or cmd == "options" then
		ns.Main:Open()
		ns.Main:ShowPage("settings")
	elseif cmd == "usage" then
		ns.Main:Open()
		ns.Main:ShowPage("usage")
	elseif cmd == "status" then
		Status()
	elseif cmd == "tracker" then
		ns.db.settings.tracker = not ns.db.settings.tracker
		ns.Tracker:Refresh()
		ns.Print("Tracker " .. (ns.db.settings.tracker and "shown" or "hidden"))
	elseif cmd == "unlock" or cmd == "lock" then
		ns.db.settings.trackerLocked = cmd == "lock"
		ns.Print("Tracker " .. (cmd == "lock" and "locked" or "unlocked — drag its header to move it"))
	elseif cmd == "say" and rest ~= "" then
		ns.Speak(rest)
	elseif cmd == "hush" then
		ns.Hush()
	elseif cmd == "selftest" or cmd == "test" then
		ns.SelfTest()
	elseif cmd == "report" then
		ns.Main:ShowPage("threads")
		ns.Main:Report(rest)
	elseif cmd == "shot" or cmd == "screenshot" then
		ns.Main:Open()
		ns.Main:AttachScreenshot()
	elseif cmd == "errors" then
		local list = ns.db.errors or {}
		if rest == "clear" then
			ns.db.errors = {}
			ns.errors = {}
			ns.Print("Cleared.")
		elseif #list == 0 then
			ns.Print("No errors recorded.")
		else
			for i = math.max(1, #list - 4), #list do
				local e = list[i]
				ns.Print(ns.ChatColor("grey", date("%H:%M:%S", e.t)) .. " " .. ns.ChatColor("red", e.msg))
			end
			ns.Print(ns.ChatColor("grey", "(/amp errors clear to reset. They're also saved with the addon's data on /reload.)"))
		end
	else
		ns.Print("/amp — open the window")
		ns.Print("/amp new [text] — start a new thread")
		ns.Print("/amp report [what went wrong] — diagnostics + screenshot into the message box")
		ns.Print("/amp shot — attach a screenshot to your next message")
		ns.Print("/amp selftest | usage | settings | status | tracker | unlock | lock | hush | errors")
	end
end
