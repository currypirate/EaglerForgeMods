ModAPI.addEventListener("update", () => {
    if (ModAPI.mc.currentScreen?.title?.includes("Disconnected")) {
        // Trigger reconnect logic
        ModAPI.displayToChat("§eAuto-reconnecting...");
        // Call connect method (specific name depends on version)
    }
});