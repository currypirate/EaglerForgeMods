ModAPI.dedicatedServer.appendCode(function() {
    ModAPI.addEventListener("processcommand", (e) => {
        if (e.command.startsWith("/unlucky")) {
            e.preventDefault();
            const p = e.sender;
            const x = Math.floor(p.posX), y = Math.floor(p.posY), z = Math.floor(p.posZ);
            ModAPI.server.world.setBlock(x, y, z, ModAPI.blocks["tnt"]);
        }
    });
});