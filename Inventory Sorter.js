ModAPI.addEventListener("sendchatmessage", (e) => {
    if (e.message === "/sort") {
        e.preventDefault();
        ModAPI.require("player");
        const inv = ModAPI.player.inventory;
        // Sort mainInventory by item ID
        inv.mainInventory.sort((a, b) => (a?.itemID || 0) - (b?.itemID || 0));
        inv.reload();
    }
});