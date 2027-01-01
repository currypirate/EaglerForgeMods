ModAPI.addEventListener("frame", () => {
    const fps = ModAPI.getFPS();
    ModAPI.drawStringWithShadow({
        msg: "FPS: " + fps,
        x: 5, y: 5, color: 0xFFFFFF
    });
});