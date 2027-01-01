// Disable particle effects
ModAPI.hooks.methods.net_minecraft_client_particle_EffectRenderer_addEffect = function() {};
ModAPI.hooks.methods.net_minecraft_client_particle_EffectRenderer_addBlockDestroyEffects = function() {};