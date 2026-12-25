"""Browser acceptance against the isolated preview. Does not submit any writes."""
import os
from playwright.sync_api import expect, sync_playwright


def check():
    base = "http://127.0.0.1:5186"
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=os.getenv("BC_BROWSER", "chrome"))
        page = browser.new_page(viewport={"width": 1440, "height": 940})
        page.set_default_timeout(8000)
        assert page.request.get(base + "/api/auth/me").json().get("preview") is True
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.goto(base + "/#/overview")
        main = page.locator("main")
        button = lambda name: page.get_by_role("button", name=name, exact=True).first
        expect(main.get_by_role("heading", name="工作台")).to_be_visible()
        expect(page.get_by_role("link", name="版本公告")).to_be_visible()
        assert page.url.endswith("#/overview")
        expect(main.get_by_text("活跃成员", exact=True)).to_be_visible()
        expect(main.get_by_text("成功出图", exact=True)).to_be_visible()
        expect(main.get_by_text("运行项目", exact=True)).to_be_visible()
        expect(main.get_by_text("待处理", exact=True)).to_be_visible()
        expect(main.get_by_text("每日成功出图")).to_be_visible()
        expect(main.get_by_text("待办与近期动态")).to_be_visible()
        expect(main.get_by_role("heading", name="租户状态")).to_have_count(0)
        expect(main.get_by_role("tab", name="租户状态")).to_be_visible()
        page.set_viewport_size({"width": 1280, "height": 800})
        expect(main.get_by_text("活跃成员", exact=True)).to_be_visible()
        expect(main.get_by_text("每日成功出图")).to_be_visible()
        page.set_viewport_size({"width": 1440, "height": 940})
        button("查看成功出图").click()
        expect(main.get_by_role("heading", name="使用分析")).to_be_visible()
        expect(main.get_by_role("tab", name="数据总览")).to_be_visible()
        expect(main.get_by_role("tab", name="功能与漏斗")).to_be_visible()
        expect(main.get_by_role("tab", name="成员总表")).to_be_visible()
        expect(main.get_by_role("navigation", name="使用分析分区")).to_have_count(0)
        expect(main.get_by_text("留存概况")).to_be_visible()
        expect(main.get_by_text("功能采纳摘要")).to_be_visible()
        expect(main.get_by_text("双口径费用对照")).to_be_visible()
        expect(main.get_by_text("生图费用估算", exact=True).first).to_be_visible()
        expect(main.get_by_text("grsai 平台参考金额", exact=True).first).to_be_visible()
        expect(main.get_by_text("绝不相加")).to_be_visible()
        page.get_by_role("tab", name="生图模型").click()
        page.get_by_role("tab", name="功能与漏斗").click()
        expect(main.get_by_text("Image2 生图漏斗")).to_be_visible()
        expect(main.get_by_text("入口偏好分布")).to_be_visible()
        expect(main.get_by_text("结果操作分布")).to_be_visible()
        expect(main.get_by_text("入口操作仅覆盖模板卡/管理模板/历史，不作为漏斗第一步分母")).to_be_visible()
        expect(main.get_by_text("功能采纳明细")).to_be_visible()
        page.reload()
        expect(main.get_by_role("tab", name="功能与漏斗")).to_have_attribute(
            "aria-selected", "true"
        )
        page.get_by_role("tab", name="成员总表").click()
        search = page.get_by_placeholder("搜索成员、账号或角色")
        search.fill("陈可")
        expect(page.get_by_role("button", name="明细", exact=True)).to_have_count(0)
        button("陈可").click()
        sheet = page.get_by_role("dialog")
        expect(sheet.get_by_text("个人每日趋势")).to_be_visible()
        expect(sheet.get_by_text("个人功能采纳")).to_be_visible()
        expect(sheet.get_by_text("个人生图漏斗")).to_be_visible()
        expect(
            sheet.get_by_text(
                "生图费用估算（按出图单价估算，与平台消费参考金额口径不同）"
            ).first
        ).to_be_visible()
        expect(sheet.get_by_text("更多分布")).to_be_visible()
        expect(sheet.get_by_text("生图模型分布")).to_have_count(0)
        sheet.get_by_text("更多分布").click()
        expect(sheet.get_by_text("生图模型分布")).to_be_visible()
        rows = sheet.locator("tbody tr")
        assert rows.count() > 0
        multiple = False
        for row in rows.all():
            cells = row.locator("td").all_inner_texts()
            if len(cells) < 3:
                continue
            _, jobs, images = cells[:3]
            if not jobs.isdigit() or not images.isdigit():
                continue
            multiple |= int(images) > int(jobs)
        assert multiple
        page.keyboard.press("Escape")
        expect(sheet).not_to_be_visible()
        expect(search).to_have_value("陈可")
        assert "usageRange=7" in page.url
        assert "usageSection=members" in page.url
        assert "/baoluo/usage" in page.url
        assert page.evaluate(
            "document.documentElement.scrollWidth <= window.innerWidth"
        )
        page.set_viewport_size({"width": 900, "height": 800})
        assert page.evaluate(
            "document.documentElement.scrollWidth <= window.innerWidth"
        )
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate(
            "document.documentElement.scrollWidth <= window.innerWidth"
        )
        page.set_viewport_size({"width": 1440, "height": 940})
        page.get_by_role("link", name="角色与权限").click()
        expect(page.get_by_role("tab", name="权限配置")).to_have_attribute(
            "aria-selected", "true"
        )
        expect(page.get_by_role("tab", name="功能权限")).to_be_visible()
        page.get_by_role("switch").first.click()
        expect(main.get_by_text("处修改未保存")).to_be_visible()
        button("保存").click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_contain_text("继承成员")
        dialog.get_by_role("button", name="陈可").click()
        drawer = page.get_by_role("dialog").filter(has_text="权限与授权")
        expect(drawer.get_by_role("tab", name="权限与授权")).to_have_attribute("aria-selected", "true")
        assert "/baoluo/roles" in page.url
        expect(page.locator("main").get_by_role("heading", name="角色与权限", include_hidden=True)).to_have_count(1)
        drawer.get_by_role("button", name="取消").click()
        expect(dialog).to_contain_text("直接成员")
        # Intercept this request before it can write. A conflict must not discard edits.
        def conflict(route):
            assert route.request.headers.get("if-match")
            route.fulfill(status=409, json={"detail":"配置有更新"})
        page.route("**/api/baoluo/roles/member/features", conflict)
        button("确认保存").click()
        expect(dialog).to_contain_text("使用最新数据重新预览")
        button("返回编辑").click()
        button("重置").click()
        page.get_by_role("tab", name="成员名单").click()
        expect(page.get_by_placeholder("搜索姓名或登录名")).to_be_visible()
        page.get_by_role("tab", name="权限配置").click()
        page.get_by_role("link", name="模型管理").click()
        expect(main.get_by_role("heading", name="模型管理")).to_be_visible()
        expect(page.get_by_role("tab", name="供应商与模型分配")).to_be_visible()
        page.get_by_role("tab", name="对话模型权限").click()
        expect(main.get_by_text("全局默认对话模型")).to_be_visible()
        expect(page.get_by_role("button", name="保存并立即生效")).to_be_visible()
        page.get_by_role("tab", name="测试环境 · 3080").click()
        expect(page.get_by_role("tab", name="对话模型权限")).to_have_count(0)
        page.get_by_role("tab", name="正式环境").click()
        page.goto(base + "/#/overview?view=tasks")
        expect(main.get_by_role("heading", name="工作台")).to_be_visible()
        button("处理").click()
        assert "stale=1" in page.url
        main.get_by_role("button", name="陈可").first.click()
        expect(page.get_by_role("tab", name="运行状态")).to_have_attribute("aria-selected", "true")
        page.get_by_role("dialog").get_by_role("button", name="取消").click()
        expect(page.get_by_role("dialog")).not_to_be_visible()
        button("切换主题").click()
        expect(page.locator("html")).to_have_class("dark")
        page.reload()
        expect(page.locator("html")).to_have_class("dark")
        button("切换主题").click()
        main.get_by_role("button", name="陈可").first.click()
        page.set_viewport_size({"width": 390, "height": 844})
        expect(page.get_by_role("heading", name="陈可")).to_be_visible()
        assert main.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        page.set_viewport_size({"width": 1280, "height": 800})
        for path in ("projects", "baoluo/status"):
            page.goto(base + "/#/" + path)
            main.get_by_role("button", name="日志", exact=True).first.click()
            expect(dialog.locator("pre")).not_to_contain_text("正在连接日志")
            expect(dialog.locator("pre")).not_to_contain_text("暂无日志")
            page.keyboard.press("Escape")
            expect(dialog).not_to_be_visible()
        page.route("**/api/auth/me", lambda r: r.fulfill(json={"username":"limited", "visibleMenus":["/overview"], "preview":True}))
        page.goto(base + "/#/baoluo/announcements")
        page.reload()
        expect(main).to_contain_text("没有访问权限")
        expect(page.get_by_role("link", name="版本公告")).to_have_count(0)
        page.route("**/api/baoluo/roles", lambda r: r.fulfill(status=401, json={"detail":"expired"}))
        page.reload()
        expect(page.get_by_label("密码")).to_be_visible()
        assert not errors, errors
        browser.close()
        print("PASS: navigation, usage math, filters, role preview, pending members, theme, mobile, menu restrictions, session expiry")


if __name__ == "__main__":
    check()
