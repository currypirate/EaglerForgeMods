const blockedPatterns = [/buy gold/i, /free money/i];
ModAPI.addEventListener("sendchatmessage", (e) => {
    if (blockedPatterns.some(p => p.test(e.message))) {
        e.preventDefault();
        ModAPI.displayToChat("§cMessage blocked.");
    }
});