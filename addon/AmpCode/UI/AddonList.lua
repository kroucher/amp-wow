-- The game's AddOns list: hide the live-update slot addons (AmpCode_S###), which
-- would otherwise fill it with over a thousand entries. Only the list's data is
-- filtered; the slots stay enabled and load on demand as before.
--
-- Performance: on this client every TreeNode:Remove() invalidates the provider,
-- and the ScrollBox answers each invalidation with an immediate FullUpdate
-- (re-linearize the whole tree, re-init the visible rows). Removing ~1200 slots
-- one by one therefore ran ~1200 full list updates on every AddonList_Update,
-- i.e. on every open, search keystroke and enable/disable click. Here the slots
-- are detached without invalidation and the list is invalidated once.

local _, ns = ...

-- Addon indexes are fixed for the whole session, so classify each one once.
local isSlot = {}
local function IsSlot(index)
	local v = isSlot[index]
	if v == nil then
		local name = C_AddOns.GetAddOnName and C_AddOns.GetAddOnName(index) or C_AddOns.GetAddOnInfo(index)
		v = (name and name:match("^AmpCode_S%d+$")) and true or false
		isSlot[index] = v
	end
	return v
end

local function HideTransportSlots(provider)
	if not provider or not provider.EnumerateEntireRange then return end

	-- Collect first: never change the tree while enumerating it.
	local byParent, flat, other = {}, {}, {}
	for _, node in provider:EnumerateEntireRange() do
		local data = node.GetData and node:GetData() or node
		if type(data) == "table" and data.addonIndex and IsSlot(data.addonIndex) then
			local parent = node.parent
			if parent and parent.nodes and provider.Invalidate then
				local set = byParent[parent]
				if not set then
					set = { count = 0, nodes = {} }
					byParent[parent] = set
				end
				set.count = set.count + 1
				set.nodes[node] = true
			elseif node.GetData then
				other[#other + 1] = node
			else
				flat[#flat + 1] = data
			end
		end
	end

	-- Tree provider: detach the slot nodes without per-node invalidation.
	for parent, set in pairs(byParent) do
		if set.count == #parent.nodes then
			-- Every child is a slot (the AmpCode group): drop them all at once.
			parent.nodes = {}
		else
			local kept = {}
			for _, child in ipairs(parent.nodes) do
				if not set.nodes[child] then kept[#kept + 1] = child end
			end
			parent.nodes = kept
		end
	end
	if next(byParent) then
		provider:Invalidate() -- one list update instead of one per slot
	end

	if not provider.Remove then return end
	-- Older trees need the original per-node removal. Flat lists take a batch.
	for _, node in ipairs(other) do provider:Remove(node) end
	if #flat > 0 then provider:Remove(unpack(flat)) end
end

local hookedScrollBox
local function InstallAddonListFilter()
	local scrollBox = AddonList and AddonList.ScrollBox
	if not scrollBox or hookedScrollBox == scrollBox then return end
	hookedScrollBox = scrollBox
	hooksecurefunc(scrollBox, "SetDataProvider", ns.Safe(function(_, provider)
		HideTransportSlots(provider)
	end))
	HideTransportSlots(scrollBox:GetDataProvider())
end

ns:On("Login", InstallAddonListFilter)
ns:RegisterEvent("ADDON_LOADED", InstallAddonListFilter)
