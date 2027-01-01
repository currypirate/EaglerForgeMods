ModAPI.require("world");
ModAPI.addEventListener("frame", () => {
    ModAPI.world.loadedEntityList.forEach(entity => {
        if (entity.getEntityId && entity.attackTarget) {
            // Render marker above entity (requires drawRect/drawStringWithShadow API)
            ModAPI.drawStringWithShadow({
                msg: "!",
                x: entity.posX, y: entity.posY + 2, color: 0xFF0000
            });
        }
    });
});