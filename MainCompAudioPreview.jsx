/*
 * 主合成音乐预览 (Main Comp Audio Preview) v1.1.0
 * ------------------------------------------------------------
 * 在任意子合成 / 多层嵌套合成中，直接试听"主合成"里的音乐。
 *
 * 原理：
 *   1. 从主合成向下查找到当前合成的嵌套路径（可多层）。
 *   2. 按每一层预合成图层的「起始时间 / 时间伸缩」累计出时间映射。
 *   3. 把主合成里的音频图层复制到当前合成，并换算起始时间、伸缩、入出点，
 *      保证和在主合成里听到的位置完全一致。
 *   4. 复制出的图层设为「参考图层(Guide Layer)」并锁定：
 *      参考图层不会在上级合成中生效，也默认不参与渲染，
 *      所以回到主合成预览/渲染时不会出现重复的音乐。
 *
 * 安装：
 *   放入  After Effects 安装目录/Support Files/Scripts/ScriptUI Panels/
 *   重启 AE 后在「窗口」菜单底部打开，可停靠。
 *   也可以通过「文件 > 脚本 > 运行脚本文件」直接运行（浮动窗口）。
 */

(function MainCompAudioPreview(thisObj) {

    var SCRIPT_NAME   = "主合成音乐预览";
    var VERSION       = "1.1.0";
    var SETTINGS      = "MainCompAudioPreview";
    var LAYER_PREFIX  = "♪主合成音乐 | ";   // ♪
    var LAYER_COMMENT = "__MCAP_PREVIEW_AUDIO__";
    var MAIN_TAG      = "[MCAP:主合成]";
    var LABEL_COLOR   = 11;                       // 图层标签颜色(橙色)
    var MAX_PATHS     = 50;

    // ------------------------------------------------------------------ 工具函数

    // 可预期的提示（显示在面板状态栏里，不弹窗打断操作）
    var lastError = "", hasWarning = false;
    function fail(msg) { lastError = msg; return null; }

    function layerIdMap(comp) {
        var map = {};
        for (var i = 1; i <= comp.numLayers; i++) map["k" + comp.layer(i).id] = true;
        return map;
    }

    // AE 会把复制的图层插到"当前选中图层"的上面，而不是固定在第 1 层。
    // 所以复制前先取消选择，复制后再按图层 ID 确认，避免误改用户自己的图层。
    function deselectAll(comp) {
        var sel = comp.selectedLayers, keep = [];
        for (var i = 0; i < sel.length; i++) keep.push(sel[i]);
        for (i = 0; i < keep.length; i++) keep[i].selected = false;
        return keep;
    }
    function restoreSelection(comp, keep) {
        deselectAll(comp);
        for (var i = 0; i < keep.length; i++) { try { keep[i].selected = true; } catch (e) {} }
    }

    function findNewLayer(comp, before, countBefore) {
        if (comp.numLayers !== countBefore + 1) throw new Error("图层没有复制成功");
        if (comp.layer(1).id === undefined) return comp.layer(1); // AE 2021 及更早没有 layer.id
        for (var i = 1; i <= comp.numLayers; i++) {
            if (!before["k" + comp.layer(i).id]) return comp.layer(i);
        }
        throw new Error("找不到复制后的图层");
    }

    function getActiveComp() {
        var item = app.project ? app.project.activeItem : null;
        return (item && item instanceof CompItem) ? item : null;
    }

    function fmtTime(t, fps) {
        try { return timeToCurrentFormat(t, fps); } catch (e) { return t.toFixed(3) + "s"; }
    }

    function isPreviewLayer(layer) {
        try {
            if (layer.comment === LAYER_COMMENT) return true;
        } catch (e) {}
        return layer.name.indexOf(LAYER_PREFIX) === 0;
    }

    function hasMainTag(comp) {
        return comp.comment && comp.comment.indexOf(MAIN_TAG) >= 0;
    }

    function findMarkedMainComps() {
        var res = [];
        for (var i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof CompItem && hasMainTag(it)) res.push(it);
        }
        return res;
    }

    // 创建 "comp 是否(间接)包含 target" 的判定器（带缓存）
    function makeContainsFn(target) {
        var cache = {};
        function contains(comp) {
            if (comp.id === target.id) return true;
            if (cache[comp.id] !== undefined) return cache[comp.id];
            cache[comp.id] = false; // 防止环
            for (var i = 1; i <= comp.numLayers; i++) {
                var src = comp.layer(i).source;
                if (src && src instanceof CompItem && contains(src)) {
                    cache[comp.id] = true;
                    return true;
                }
            }
            return false;
        }
        return contains;
    }

    // 从 main 向下查找到 target 的所有嵌套路径（每条路径是预合成图层数组）
    function findPaths(main, target, contains) {
        var results = [];
        function dfs(comp, chain, depth) {
            if (results.length >= MAX_PATHS || depth > 40) return;
            for (var i = 1; i <= comp.numLayers; i++) {
                var L = comp.layer(i);
                var src = L.source;
                if (!src || !(src instanceof CompItem)) continue;
                if (src.id === target.id) {
                    results.push(chain.concat([L]));
                } else if (contains(src)) {
                    dfs(src, chain.concat([L]), depth + 1);
                }
            }
        }
        dfs(main, [], 0);
        return results;
    }

    // 向上查找顶层合成（未被任何合成使用的合成）
    function findRootComps(comp) {
        var roots = [], seen = {}, stack = [comp];
        while (stack.length) {
            var c = stack.pop();
            if (seen[c.id]) continue;
            seen[c.id] = true;
            var used = c.usedIn;
            if (used.length === 0) {
                if (c.id !== comp.id) roots.push(c);
            } else {
                for (var i = 0; i < used.length; i++) stack.push(used[i]);
            }
        }
        return roots;
    }

    // 预合成里是否有"真实"音频（忽略本脚本的预览图层和参考图层，它们在上级合成中不发声）
    function compHasRealAudio(comp, seen) {
        seen = seen || {};
        if (seen[comp.id]) return false;
        seen[comp.id] = true;
        for (var i = 1; i <= comp.numLayers; i++) {
            var L = comp.layer(i);
            if (!(L instanceof AVLayer)) continue;
            if (isPreviewLayer(L) || L.guideLayer) continue;
            if (!L.hasAudio || !L.audioEnabled) continue;
            var src = L.source;
            if (!(src instanceof CompItem) || compHasRealAudio(src, seen)) return true;
        }
        return false;
    }

    // 收集主合成中需要导入的音频图层
    function collectAudioLayers(main, contains, opts) {
        var res = [];
        for (var i = 1; i <= main.numLayers; i++) {
            var L = main.layer(i);
            if (!(L instanceof AVLayer)) continue;
            if (isPreviewLayer(L)) continue;
            if (!L.hasAudio) continue;
            if (opts.onlyEnabled && !L.audioEnabled) continue;
            var src = L.source;
            if (src instanceof CompItem) {
                if (!opts.includeComps) continue;
                if (contains(src)) continue; // 包含当前合成的预合成不能复制（会循环引用）
                if (!compHasRealAudio(src)) continue;
            }
            res.push(L);
        }
        return res;
    }

    // 路径 -> 时间映射： t_main = S + K * t_current
    function computeMapping(path) {
        var S = 0, K = 1, warnings = [];
        for (var i = 0; i < path.length; i++) {
            var L = path[i];
            S = S + K * L.startTime;
            K = K * (L.stretch / 100);
            if (L.timeRemapEnabled) {
                warnings.push("「" + L.containingComp.name + "」中的图层「" + L.name +
                              "」启用了时间重映射，脚本按线性时间计算，音乐位置可能不准。");
            }
        }
        return { S: S, K: K, warnings: warnings };
    }

    function describePath(path, main) {
        var s = main.name;
        for (var i = 0; i < path.length; i++) {
            var L = path[i];
            s += "  >  " + L.source.name + " (@" + fmtTime(L.startTime, L.containingComp.frameRate) + ")";
        }
        return s;
    }

    // ------------------------------------------------------------------ 主要操作

    // 移除预览图层。1.0 版可能把用户自己的图层误标成预览图层，
    // 所以没有声音的图层一律不删，放进 kept 里提醒用户。
    function removePreviewLayers(comp) {
        var n = 0, kept = [];
        for (var i = comp.numLayers; i >= 1; i--) {
            var L = comp.layer(i);
            if (!isPreviewLayer(L)) continue;
            if (!(L instanceof AVLayer) || !L.hasAudio) { kept.push(L.name); continue; }
            L.locked = false;
            L.remove();
            n++;
        }
        return { count: n, kept: kept };
    }

    // 查找会在上级合成里重复发声的同源音频（1.0 版遗留，或手动复制进来的）
    function findDuplicateAudio(comp, audioLayers) {
        var res = [];
        for (var i = 1; i <= comp.numLayers; i++) {
            var L = comp.layer(i);
            if (!(L instanceof AVLayer) || !L.hasAudio || !L.audioEnabled || L.guideLayer) continue;
            for (var k = 0; k < audioLayers.length; k++) {
                if (L.source && audioLayers[k].source && L.source.id === audioLayers[k].source.id) {
                    res.push("第 " + L.index + " 层「" + L.name + "」");
                    break;
                }
            }
        }
        return res;
    }

    function damagedNote(names) {
        hasWarning = true;
        return "以下图层可能被 1.0 版误改，已保留，请检查：" + names.join("、");
    }

    function resolveMainComp(target) {
        // 1. 优先使用手动标记的主合成
        var marked = findMarkedMainComps();
        for (var i = 0; i < marked.length; i++) {
            if (marked[i].id === target.id) {
                return { error: "这里就是主合成\n直接按空格预览即可。" };
            }
        }
        var contains = makeContainsFn(target);
        for (i = 0; i < marked.length; i++) {
            if (contains(marked[i])) return { main: marked[i], contains: contains, auto: false };
        }

        // 2. 自动检测：向上找顶层合成，优先选含音频的
        var roots = findRootComps(target);
        if (roots.length === 0) {
            return { error: "这个合成没有嵌套在别的合成里\n" +
                            "请打开一个子合成再导入。" };
        }
        var opts = { onlyEnabled: true, includeComps: true };
        for (i = 0; i < roots.length; i++) {
            if (collectAudioLayers(roots[i], contains, opts).length > 0) {
                return { main: roots[i], contains: contains, auto: true };
            }
        }
        return { error: "上层合成里没有找到音乐\n" +
                        "请打开放音乐的主合成，点「设为主合成」。" };
    }

    function choosePath(paths, main, target) {
        if (paths.length === 1) return paths[0];
        var dlg = new Window("dialog", SCRIPT_NAME + " - 选择实例");
        dlg.orientation = "column";
        dlg.alignChildren = ["fill", "top"];
        dlg.add("statictext", undefined,
                "「" + target.name + "」在主合成中出现了 " + paths.length + " 次，请选择要对齐的那一次：");
        var dd = dlg.add("dropdownlist", undefined, []);
        for (var i = 0; i < paths.length; i++) {
            var m = computeMapping(paths[i]);
            dd.add("item", (i + 1) + ".  主合成 " + fmtTime(m.S, main.frameRate) + "  |  " + describePath(paths[i], main));
        }
        dd.selection = 0;
        dd.preferredSize.width = 560;
        var btns = dlg.add("group");
        btns.alignment = "right";
        btns.add("button", undefined, "确定", { name: "ok" });
        btns.add("button", undefined, "取消", { name: "cancel" });
        if (dlg.show() !== 1) return null;
        return paths[dd.selection.index];
    }

    function setInOut(layer, inP, outP) {
        try {
            layer.inPoint = inP;
            layer.outPoint = outP;
        } catch (e) {
            try {
                layer.outPoint = outP;
                layer.inPoint = inP;
            } catch (e2) {}
        }
    }

    function importMainAudio(opts) {
        var target = getActiveComp();
        if (!target) { return fail("请先打开一个子合成"); }

        var r = resolveMainComp(target);
        if (r.error) { return fail(r.error); }
        var main = r.main;

        var paths = findPaths(main, target, r.contains);
        if (paths.length === 0) {
            return fail("在主合成「" + main.name + "」中找不到当前合成「" + target.name + "」。");
        }
        var path = opts.askInstance ? choosePath(paths, main, target) : paths[0];
        if (!path) return null;

        var map = computeMapping(path);
        var S = map.S, K = map.K;
        if (K === 0) { return fail("嵌套图层的时间伸缩为 0，无法换算"); }

        var audioLayers = collectAudioLayers(main, r.contains, opts);
        if (audioLayers.length === 0) {
            return fail("主合成「" + main.name + "」里没有可导入的音频");
        }

        var added = 0, inRange = 0, failed = [], damaged = [], selection = [];
        app.beginUndoGroup(SCRIPT_NAME);
        try {
            var rm = removePreviewLayers(target);
            damaged = rm.kept;
            selection = deselectAll(target);

            // 倒序复制，使导入后的图层顺序与主合成一致
            for (var i = audioLayers.length - 1; i >= 0; i--) {
                var A = audioLayers[i], N = null;
                try {
                    deselectAll(target);
                    var before = layerIdMap(target), countBefore = target.numLayers;
                    A.copyToComp(target);
                    N = findNewLayer(target, before, countBefore);

                    N.locked = false;
                    N.guideLayer = true; // 最先设置：保证它不会在上级合成里重复发声
                    try { N.parent = null; } catch (e0) {}
                    N.solo = false;
                    if (N.hasVideo) N.enabled = false;
                    N.audioEnabled = true;

                    // 时间换算
                    var newStretch = A.stretch / K;
                    var newStart   = (A.startTime - S) / K;
                    // 倒放图层的入点大于出点，这是 AE 的正常表示，不能按大小重排
                    var newIn  = (A.inPoint  - S) / K;
                    var newOut = (A.outPoint - S) / K;

                    N.stretch   = newStretch;
                    N.startTime = newStart;
                    setInOut(N, newIn, newOut);

                    N.name       = LAYER_PREFIX + A.name;
                    try { N.comment = LAYER_COMMENT; } catch (eC) {}
                    N.label      = LABEL_COLOR;
                    if (opts.shy) N.shy = true;
                    N.moveToEnd();
                    if (opts.lock) N.locked = true;

                    added++;
                    if (Math.max(newIn, newOut) > 0 && Math.min(newIn, newOut) < target.duration) inRange++;
                } catch (eL) {
                    failed.push(A.name + "：" + eL.toString());
                    if (N) { try { N.locked = false; N.remove(); } catch (eR) {} } // 不留下半成品
                }
            }
        } finally {
            restoreSelection(target, selection);
            app.endUndoGroup();
        }

        if (added === 0) return fail("导入失败：\n" + failed.join("\n"));
        var info = [];
        info.push("已同步 " + added + " 个音频图层" + (inRange < added ? "（" + inRange + " 个在当前时间范围内）" : "") + "，按空格预览");
        info.push("取自：" + main.name + (r.auto ? "（自动）" : "（已指定）"));
        info.push("本合成开头 = 主合成 " + fmtTime(S, main.frameRate) +
                  (Math.abs(K - 1) > 1e-6 ? "，伸缩 " + (K * 100).toFixed(1) + "%" : ""));
        if (path.length > 1) info.push("路径：" + describePath(path, main));
        if (paths.length > 1 && !opts.askInstance) info.push("本合成在主合成中出现 " + paths.length + " 次，已对齐第 1 次");

        // 需要处理的问题放在最前面
        var notes = map.warnings.slice(0);
        var dup = findDuplicateAudio(target, audioLayers);
        if (dup.length) notes.push(dup.join("、") + "是同一段音乐的普通图层，回主合成会重复发声，不需要请删除");
        if (failed.length) notes.push("未能导入：" + failed.join("；"));
        if (damaged.length) notes.push(damagedNote(damaged));
        if (notes.length) hasWarning = true;
        info = [info[0]].concat(notes, info.slice(1));
        return info.join("\n");
    }

    function removeFromActive() {
        var c = getActiveComp();
        if (!c) { return fail("请先打开一个合成"); }
        app.beginUndoGroup(SCRIPT_NAME + " - 移除");
        var rm = removePreviewLayers(c), n = rm.count;
        app.endUndoGroup();
        if (rm.kept.length) return "已移除 " + n + " 个预览图层\n" + damagedNote(rm.kept);
        return n ? "已移除 " + n + " 个预览图层" : "当前合成里没有预览音乐";
    }

    function removeFromAll() {
        app.beginUndoGroup(SCRIPT_NAME + " - 全部移除");
        var n = 0, comps = 0, kept = [];
        for (var i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof CompItem) {
                var rm = removePreviewLayers(it);
                if (rm.count) { n += rm.count; comps++; }
                for (var k = 0; k < rm.kept.length; k++) kept.push(it.name + " / " + rm.kept[k]);
            }
        }
        app.endUndoGroup();
        if (kept.length) return "已从 " + comps + " 个合成移除 " + n + " 个预览图层\n" + damagedNote(kept);
        return n ? "已从 " + comps + " 个合成移除 " + n + " 个预览图层" : "项目里没有预览音乐";
    }

    function markMain() {
        var c = getActiveComp();
        if (!c) { return fail("请先打开主合成"); }
        app.beginUndoGroup(SCRIPT_NAME + " - 标记主合成");
        var marked = findMarkedMainComps();
        for (var i = 0; i < marked.length; i++) {
            marked[i].comment = marked[i].comment.split(MAIN_TAG).join("");
        }
        c.comment = (c.comment ? c.comment + " " : "") + MAIN_TAG;
        app.endUndoGroup();
        return "已指定「" + c.name + "」为主合成\n指定会随项目保存。";
    }

    function unmarkMain() {
        app.beginUndoGroup(SCRIPT_NAME + " - 取消标记");
        var marked = findMarkedMainComps();
        for (var i = 0; i < marked.length; i++) {
            marked[i].comment = marked[i].comment.split(MAIN_TAG).join("").replace(/^\s+|\s+$/g, "");
        }
        app.endUndoGroup();
        return "已改回自动识别主合成";
    }

    function markedMainName() {
        var m = app.project ? findMarkedMainComps() : [];
        return m.length ? m[0].name : "";
    }

    // ------------------------------------------------------------------ 设置（记住上次的勾选）

    function loadFlag(key, def) {
        try {
            if (app.settings.haveSetting(SETTINGS, key)) return app.settings.getSetting(SETTINGS, key) === "1";
        } catch (e) {}
        return def;
    }
    function saveFlag(key, value) {
        try { app.settings.saveSetting(SETTINGS, key, value ? "1" : "0"); } catch (e) {}
    }

    // ------------------------------------------------------------------ 界面

    var COLOR = {
        accent:  [0.16, 0.47, 0.90, 1],
        hover:   [0.24, 0.55, 0.97, 1],
        pressed: [0.11, 0.37, 0.74, 1],
        white:   [1, 1, 1, 1],
        dim:     [0.62, 0.62, 0.62, 1],
        ok:      [0.45, 0.82, 0.55, 1],
        warn:    [0.98, 0.70, 0.32, 1]
    };

    function setColor(ctrl, c) {
        try {
            var g = ctrl.graphics;
            g.foregroundColor = g.newPen(g.PenType.SOLID_COLOR, c, 1);
        } catch (e) {}
    }

    // 蓝色主按钮；自绘失败时退回文字
    function drawPrimary(state) {
        var g = this.graphics, w = this.size[0], h = this.size[1];
        var c = COLOR.accent;
        if (state && state.leftButtonPressed) c = COLOR.pressed;
        else if (state && state.mouseOver) c = COLOR.hover;
        g.newPath();
        g.rectPath(0, 0, w, h);
        g.fillPath(g.newBrush(g.BrushType.SOLID_COLOR, c));
        var font = ScriptUI.newFont("dialog", "BOLD", 13);
        var m = g.measureString(this.label, font);
        g.drawString(this.label, g.newPen(g.PenType.SOLID_COLOR, COLOR.white, 1),
                     Math.round((w - m[0]) / 2), Math.round((h - m[1]) / 2), font);
    }

    function buildUI(thisObj) {
        var win = (thisObj instanceof Panel)
            ? thisObj
            : new Window("palette", SCRIPT_NAME + "  v" + VERSION, undefined, { resizeable: true });
        win.orientation = "column";
        win.alignChildren = ["fill", "top"];
        win.spacing = 8;
        win.margins = 10;

        // 主按钮：最常用的操作放最上面
        var btnImport = win.add("iconbutton", undefined, undefined, { style: "toolbutton" });
        btnImport.label = "导入 / 同步音乐";
        btnImport.preferredSize = [220, 38];
        btnImport.onDraw = drawPrimary;
        btnImport.helpTip = "把主合成的音乐按对应位置放进当前合成。再点一次会重新对齐。";

        // 状态
        var stHead = win.add("statictext", undefined, "打开子合成，点上面的按钮", { truncate: "end" });
        stHead.preferredSize.width = 220;
        var stBody = win.add("statictext", undefined, "", { multiline: true });
        stBody.preferredSize = [220, 34];
        setColor(stBody, COLOR.dim);

        // 主合成
        var gMain = win.add("group");
        gMain.alignment = ["fill", "top"];
        gMain.alignChildren = ["left", "center"];
        gMain.spacing = 6;
        var stMain = gMain.add("statictext", undefined, "", { truncate: "middle" });
        stMain.alignment = ["fill", "center"];
        stMain.preferredSize.width = 120;
        var btnMark = gMain.add("button", undefined, "设为主合成");
        btnMark.alignment = ["right", "center"];
        btnMark.preferredSize = [92, 24];

        // 清理
        var gRm = win.add("group");
        gRm.alignment = ["fill", "top"];
        gRm.alignChildren = ["fill", "center"];
        gRm.spacing = 6;
        var btnRm    = gRm.add("button", undefined, "移除当前");
        var btnRmAll = gRm.add("button", undefined, "移除全部");
        btnRm.preferredSize = btnRmAll.preferredSize = [100, 24];
        btnRm.helpTip    = "删除当前合成里的预览音乐";
        btnRmAll.helpTip = "删除整个项目里的预览音乐，交付前点一次";

        // 选项（可折叠）
        var btnOpt = win.add("button", undefined, "");
        btnOpt.alignment = ["fill", "top"];
        btnOpt.preferredSize.height = 22;
        var gOpt = win.add("group");
        gOpt.orientation = "column";
        gOpt.alignment = ["fill", "top"];
        gOpt.alignChildren = ["left", "top"];
        gOpt.spacing = 5;
        gOpt.margins = [4, 0, 0, 0];

        function addOption(key, text, def, tip) {
            var cb = gOpt.add("checkbox", undefined, text);
            cb.value = loadFlag(key, def);
            cb.helpTip = tip;
            cb.onClick = function () { saveFlag(key, cb.value); };
            return cb;
        }
        var cbEnabled = addOption("onlyEnabled", "跳过已静音的图层", true, "主合成里关掉喇叭的图层不导入");
        var cbComps   = addOption("includeComps", "包含带声音的预合成", true, "例如单独的音效合成、音乐合成");
        var cbAsk     = addOption("askInstance", "多次使用时让我选位置", true, "同一个子合成在主合成里出现多次时弹窗选择；不勾则对齐第一次");
        var cbLock    = addOption("lock", "锁定导入的图层", true, "防止误拖动");
        var cbShy     = addOption("shy", "设为消隐图层", false, "配合时间轴的消隐开关把它们藏起来");

        function layoutOptions(open) {
            gOpt.visible = open;
            gOpt.maximumSize.height = open ? 1000 : 0;
            btnOpt.text = open ? "收起选项" : "选项";
        }
        layoutOptions(loadFlag("optionsOpen", false));

        btnOpt.onClick = function () {
            var open = !gOpt.visible;
            saveFlag("optionsOpen", open);
            layoutOptions(open);
            relayout();
        };

        function relayout() {
            if (win instanceof Window) {
                win.layout.layout(true);
            } else {
                win.layout.layout(true);
                win.layout.resize();
            }
        }

        // 按文字量估算状态区高度（中文按 12px、英文按 7px 宽）
        function textHeight(text) {
            var width = Math.max(160, stBody.size ? stBody.size[0] : 220), rows = 0;
            var lines = text.split("\n");
            for (var i = 0; i < lines.length; i++) {
                var w = 0;
                for (var k = 0; k < lines[i].length; k++) w += lines[i].charCodeAt(k) > 255 ? 12 : 7;
                rows += Math.max(1, Math.ceil(w / (width - 8)));
            }
            return Math.min(200, Math.max(34, rows * 17));
        }

        function refreshMain() {
            var name = markedMainName();
            stMain.text = "主合成：" + (name || "自动识别");
            stMain.helpTip = name ? "已指定「" + name + "」" : "自动使用最上层、带声音的合成";
            btnMark.text = name ? "改回自动" : "设为主合成";
            btnMark.helpTip = name ? "取消指定，改为自动识别" : "先打开主合成再点，之后都从它取音乐";
        }

        function showStatus(msg, color) {
            var i = msg.indexOf("\n");
            stHead.text = i < 0 ? msg : msg.substring(0, i);
            stHead.helpTip = msg;
            stBody.text = i < 0 ? "" : msg.substring(i + 1);
            stBody.helpTip = stBody.text;
            setColor(stHead, color);
            // 停靠面板里改 preferredSize 不生效，要同时改最小和最大高度
            var h = textHeight(stBody.text);
            stBody.minimumSize = [100, h];
            stBody.maximumSize = [10000, h];
            stBody.preferredSize = [220, h];
            relayout();
        }

        function run(fn) {
            return function () {
                lastError = ""; hasWarning = false;
                if (!app.project) { showStatus("请先打开一个项目", COLOR.warn); return; }
                try {
                    var msg = fn();
                    if (msg) showStatus(msg, hasWarning ? COLOR.warn : COLOR.ok);
                    else if (lastError) showStatus(lastError, COLOR.warn);
                } catch (e) {
                    showStatus("出错了\n" + e.toString() + (e.line ? "（第 " + e.line + " 行）" : ""), COLOR.warn);
                }
                refreshMain();
            };
        }

        btnImport.onClick = run(function () {
            return importMainAudio({
                onlyEnabled:  cbEnabled.value,
                includeComps: cbComps.value,
                askInstance:  cbAsk.value,
                lock:         cbLock.value,
                shy:          cbShy.value
            });
        });
        btnRm.onClick    = run(removeFromActive);
        btnRmAll.onClick = run(removeFromAll);
        btnMark.onClick  = run(function () { return markedMainName() ? unmarkMain() : markMain(); });

        refreshMain();
        win.onActivate = refreshMain; // 切换项目后刷新
        win.onResizing = win.onResize = function () { this.layout.resize(); };
        win.layout.layout(true);
        win.layout.resize();
        return win;
    }

    // 自动化测试用：设置 $.global.MCAP_TEST_MODE = true 时只导出函数、不建界面
    if ($.global.MCAP_TEST_MODE) {
        $.global.MCAP = {
            lastError: function () { return lastError; },
            importMainAudio: importMainAudio, removeFromActive: removeFromActive,
            removeFromAll: removeFromAll, markMain: markMain, unmarkMain: unmarkMain,
            findPaths: findPaths, computeMapping: computeMapping, makeContainsFn: makeContainsFn
        };
        return;
    }

    var ui = buildUI(thisObj);
    if (ui instanceof Window) {
        ui.center();
        ui.show();
    }

})(this);
