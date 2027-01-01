ModAPI.require("player");
// Hook attack method via ModAPI.hooks
// Specific method name depends on version, example: entityLivingBase.attackEntityFrom
ModAPI.hooks.methods.net_minecraft_entity_player_EntityPlayer_attackTargetEntityWithCurrentItem = function(target) {
    if (target && target.attackEntityFrom) {
        target.attackEntityFrom(ModAPI.player.getDamageSource(), 9999);
    }
};