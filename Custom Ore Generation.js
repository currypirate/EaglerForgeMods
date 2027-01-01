ModAPI.dedicatedServer.appendCode(function() {
    ModAPI.addEventListener("serverstart", () => {
        // Hook BiomeDecorator.generateOres
        const original = ModAPI.hooks.methods.net_minecraft_world_biome_BiomeDecorator_generateOres;
        ModAPI.hooks.methods.net_minecraft_world_biome_BiomeDecorator_generateOres = function(world, random, chunkX, chunkZ) {
            original.call(this, world, random, chunkX, chunkZ);
            // Place custom ore at random positions
            for (let i = 0; i < 5; i++) {
                const x = chunkX * 16 + random.nextInt(16);
                const z = chunkZ * 16 + random.nextInt(16);
                const y = random.nextInt(64);
                world.setBlock(x, y, z, ModAPI.blocks["diamond_ore"]);
            }
        };
    });
});