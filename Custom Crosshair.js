ModAPI.addEventListener("drawhud", () => {
    const cx = ModAPI.getdisplayWidth() / 2;
    const cy = ModAPI.getdisplayHeight() / 2;
    ModAPI.drawRect({left: cx-1, top: cy-10, right: cx+1, bottom: cy+10, color: 0xFF00FF});
    ModAPI.drawRect({left: cx-10, top: cy-1, right: cx+10, bottom: cy+1, color: 0xFF00FF});
});