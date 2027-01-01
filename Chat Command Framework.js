const commands = {};
function registerCommand(name, handler) {
    commands[name] = handler;
}
ModAPI.addEventListener("sendchatmessage", (e) => {
    if (e.message.startsWith("/")) {
        const cmd = e.message.split(" ")[0].toLowerCase();
        if (commands[cmd]) {
            e.preventDefault();
            commands[cmd](e.message.slice(cmd.length + 1).split(" "));
        }
    }
});