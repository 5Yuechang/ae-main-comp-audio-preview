// 自动化测试：建立嵌套项目，运行插件核心逻辑，核对时间对齐
(function () {
    var here = File($.fileName).parent;
    var log = [];
    function P(s) { log.push(s); }
    var fails = 0;
    function check(cond, msg) { if (!cond) fails++; P((cond ? "PASS " : "FAIL ") + msg); }
    function near(a, b) { return Math.abs(a - b) < 0.0015; }

    var origAlert = $.global.alert;
    $.global.alert = function (m) { P("[alert] " + m); };
    try {
        app.beginSuppressDialogs();
        if (app.project) app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES);
        app.newProject();
        $.global.MCAP_TEST_MODE = true;
        $.evalFile(File(here.parent.fsName + "/MainCompAudioPreview.jsx"));
        var M = $.global.MCAP;

        var foot = app.project.importFile(new ImportOptions(File(here.fsName + "/beep.wav")));

        var main = app.project.items.addComp("Main", 1920, 1080, 1, 40, 30);
        var pre1 = app.project.items.addComp("Pre1", 1920, 1080, 1, 20, 30);
        var pre2 = app.project.items.addComp("Pre2", 1920, 1080, 1, 10, 30);
        pre2.layers.addSolid([1, 0, 0], "red", 1920, 1080, 1, 10);

        // Main：音乐 A（起始 2s，入点 3s），音乐 B（起始 10s，伸缩 50%），关闭音频的 C
        var A = main.layers.add(foot); A.startTime = 2; A.inPoint = 3; A.name = "MusicA";
        var B = main.layers.add(foot); B.stretch = 50; B.startTime = 10; B.name = "MusicB";
        var C = main.layers.add(foot); C.audioEnabled = false; C.name = "MutedC";
        var sfx = app.project.items.addComp("SFX", 1920, 1080, 1, 6, 30); sfx.layers.add(foot);
        var D = main.layers.add(sfx); D.startTime = 7; D.name = "SFXLayer";

        // Pre1 在 Main 中 5s；Pre2 在 Pre1 中 3s 且伸缩 200%；Pre2 在 Main 中还有一个实例 @ 25s
        var L1 = main.layers.add(pre1); L1.startTime = 5;
        var L2 = pre1.layers.add(pre2); L2.stretch = 200; L2.startTime = 3;
        var L3 = main.layers.add(pre2); L3.startTime = 25; L3.moveToEnd();

        function verify(target, label) {
            P("---- " + label + " : " + target.name);
            target.openInViewer();
            check(app.project.activeItem === target, "active comp is " + target.name);
            var msg = M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
            P(msg);
            var contains = M.makeContainsFn(target);
            var path = M.findPaths(main, target, contains)[0];
            var map = M.computeMapping(path);
            P("S=" + map.S + " K=" + map.K);

            var previews = [];
            for (var i = 1; i <= target.numLayers; i++) {
                var l = target.layer(i);
                if (l.name.indexOf("主合成音乐") >= 0) previews.push(l);
            }
            check(previews.length === 3, "imported 3 audio layers (got " + previews.length + "), muted one skipped");
            var srcs = [A, B, D];
            for (var k = 0; k < previews.length; k++) {
                var N = previews[k];
                var src = null;
                for (var s = 0; s < srcs.length; s++) if (N.name.indexOf(srcs[s].name) >= 0) src = srcs[s];
                check(N.guideLayer && N.locked && N.audioEnabled, N.name + " guide+locked+audio on");
                check(N.index >= target.numLayers - 2, N.name + " at bottom (index " + N.index + ")");
                var expIn = (src.inPoint - map.S) / map.K, expOut = (src.outPoint - map.S) / map.K;
                check(near(N.inPoint, expIn) && near(N.outPoint, expOut),
                      N.name + " in/out " + N.inPoint.toFixed(3) + "/" + N.outPoint.toFixed(3) + " expect " + expIn.toFixed(3) + "/" + expOut.toFixed(3));
                // 逐时刻比较源素材时间
                var ok = true, worst = 0;
                for (var t = 0; t <= target.duration; t += 0.37) {
                    var tm = map.S + map.K * t;
                    var a = (tm - src.startTime) * 100 / src.stretch, b = (t - N.startTime) * 100 / N.stretch;
                    worst = Math.max(worst, Math.abs(a - b));
                    if (!near(a, b)) ok = false;
                }
                check(ok, N.name + " source time matches main at every sample (max err " + worst.toFixed(5) + "s)");
            }
            // 再次导入不应重复
            M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
            var cnt = 0;
            for (i = 1; i <= target.numLayers; i++) if (target.layer(i).name.indexOf("主合成音乐") >= 0) cnt++;
            check(cnt === 3, "re-sync keeps 3 layers (got " + cnt + ")");
        }

        var mainLayersBefore = main.numLayers;
        verify(pre2, "two-level nested, 200% stretch");
        verify(pre1, "one-level nested");
        check(main.numLayers === mainLayersBefore, "main comp untouched");

        // 选中下方图层时导入，不能误改用户图层
        pre2.openInViewer(); M.removeFromAll();
        var low = pre2.layers.addNull(); low.name = "UserLow"; low.moveToEnd();
        for (var q = 1; q <= pre2.numLayers; q++) pre2.layer(q).selected = false;
        low.selected = true;
        var cntBefore = pre2.numLayers, topName = pre2.layer(1).name, topStart = pre2.layer(1).startTime;
        M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        var lowOk = null, nPrev = 0;
        for (q = 1; q <= pre2.numLayers; q++) {
            if (pre2.layer(q).name === "UserLow") lowOk = pre2.layer(q);
            if (pre2.layer(q).name.indexOf("主合成音乐") >= 0) nPrev++;
        }
        check(lowOk && !lowOk.locked && !lowOk.guideLayer && nPrev === 3, "user's selected layer untouched, 3 previews");
        check(pre2.numLayers === cntBefore + 3, "no stray copies left");
        var top = pre2.layer(1);
        check(top.name === topName && top.startTime === topStart && top.enabled && !top.locked && !top.guideLayer, "user's top layer untouched");
        check(low.selected && pre2.selectedLayers.length === 1, "selection restored");
        // 1.0 版误标的用户图层不能被删除；同源普通音频要提醒
        top.comment = "__MCAP_PREVIEW_AUDIO__";
        var stray = pre2.layers.add(foot);
        var warn = M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        check(warn.indexOf("误改") >= 0 && warn.indexOf("重复发声") >= 0, "warns about 1.0 leftovers");
        stray.remove(); M.removeFromAll();
        check(pre2.numLayers === cntBefore, "mis-tagged silent user layer is kept");
        pre2.layer(1).comment = "";

        // 倒放的预合成
        var rev = app.project.items.addComp("Rev", 1920, 1080, 1, 6, 30);
        var LR = main.layers.add(rev); LR.stretch = -100; LR.startTime = 18;
        P("reverse layer start/in/out " + LR.startTime + "/" + LR.inPoint + "/" + LR.outPoint);
        rev.openInViewer();
        P(M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false }));
        for (q = 1; q <= rev.numLayers; q++) { var RL = rev.layer(q); P("rev " + RL.name + " stretch " + RL.stretch + " start " + RL.startTime.toFixed(3) + " in " + RL.inPoint.toFixed(3) + " out " + RL.outPoint.toFixed(3)); }
        mainLayersBefore = main.numLayers;

        // 真实渲染声音，交给 compare_audio.py 比对波形
        function render(comp, name) {
            while (app.project.renderQueue.numItems) app.project.renderQueue.item(1).remove();
            var it = app.project.renderQueue.items.add(comp), om = it.outputModule(1), tpl = null;
            for (var z = 0; z < om.templates.length; z++) if (/wav|aiff/i.test(om.templates[z]) && om.templates[z].indexOf("_HIDDEN") < 0) { tpl = om.templates[z]; if (/wav/i.test(tpl)) break; }
            if (!tpl) { P("TEMPLATES " + om.templates.join(" | ")); throw new Error("no audio template"); }
            om.applyTemplate(tpl);
            om.file = File(here.fsName + "/out_" + name + (/wav/i.test(tpl) ? ".wav" : ".aif"));
            app.project.renderQueue.render();
            P("rendered " + name + " via " + tpl);
        }
        function deselect(c) { for (var y = 1; y <= c.numLayers; y++) c.layer(y).selected = false; }
        function setGuide(comp, v) {
            for (var y = 1; y <= comp.numLayers; y++) if (comp.layer(y).name.indexOf("主合成音乐") >= 0) { var l = comp.layer(y); l.locked = false; l.guideLayer = v; }
        }
        // 渲染用的子合成也在"选中底层图层"的状态下导入（1.0 版会因此响两遍）
        var low1 = pre1.layers.addNull(); low1.moveToEnd(); deselect(pre1); low1.selected = true;
        pre1.openInViewer();
        M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        var outer = app.project.items.addComp("Outer", 1920, 1080, 1, 20, 30); outer.layers.add(pre1);
        render(main, "main");
        render(outer, "nested_guide");
        setGuide(pre1, false); setGuide(pre2, false); setGuide(rev, false);
        render(outer, "nested_noguide");
        M.removeFromAll();
        render(main, "main_clean");
        pre1.openInViewer(); M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        setGuide(pre1, false); render(pre1, "pre1");
        rev.openInViewer(); M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        setGuide(rev, false); render(rev, "rev");
        outer.remove();

        // 主合成本身
        main.openInViewer();
        var errSeen = false;
        var oldAlert = alert;
        // importMainAudio on main should refuse (alert suppressed); expect null
        var r = M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false });
        P("msg: " + M.lastError());
        check(r === null && main.numLayers === mainLayersBefore, "refuses to run in main comp");

        // 标记主合成
        P(M.markMain());
        check(main.comment.indexOf("[MCAP:主合成]") >= 0, "main comp tagged");
        pre2.openInViewer();
        P(M.importMainAudio({ onlyEnabled: true, includeComps: true, askInstance: false, lock: true, shy: false }));

        // 移除
        P(M.removeFromAll());
        var left = 0;
        for (i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof CompItem) for (var j = 1; j <= it.numLayers; j++) if (it.layer(j).name.indexOf("主合成音乐") >= 0) left++;
        }
        check(left === 0, "remove all cleans everything");
        P(M.unmarkMain());

        app.project.save(File(here.fsName + "/test_project.aep"));
        pre2.openInViewer();
        app.endSuppressDialogs(false);
    } catch (e) {
        fails++;
        P("EXCEPTION " + e.toString() + " line " + e.line);
    }
    P(fails === 0 ? "ALL PASSED" : (fails + " FAILED"));
    $.global.alert = origAlert;
    try {
        var f = File(here.fsName + "/result.txt");
        f.encoding = "UTF-8";
        if (!f.open("w")) throw new Error("open failed");
        f.write(log.join("\n")); f.close();
    } catch (ew) { origAlert(log.join("\n")); }
    $.global.MCAP_TEST_MODE = false;
})();
