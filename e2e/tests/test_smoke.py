import json

from playwright.sync_api import Page, expect

STORAGE_KEY = "kanjisurasura:v1"


def saved_state(page: Page) -> dict:
    raw = page.evaluate("key => localStorage.getItem(key)", STORAGE_KEY)
    return json.loads(raw)


def draw_line(page: Page) -> None:
    canvas = page.locator("#ink")
    canvas.scroll_into_view_if_needed()
    box = canvas.bounding_box()
    assert box is not None
    y = box["y"] + box["height"] / 2
    page.mouse.move(box["x"] + box["width"] * 0.2, y)
    page.mouse.down()
    page.mouse.move(box["x"] + box["width"] * 0.8, y, steps=10)
    page.mouse.up()


def test_first_stroke_is_traced_and_progress_is_saved(page: Page) -> None:
    page.goto("/")
    tile = page.locator('[data-action="practice"][data-k="一"]')
    expect(page.locator('[data-action="practice"]')).to_have_count(3)
    before = saved_state(page)
    assert before["day"]["done"] == []
    assert before["xp"] == 0

    tile.click()
    expect(page.locator(".big-k")).to_have_text("一")
    expect(page.locator("#guide .trace-current")).to_have_count(1)
    expect(page.locator("#guide .trace-done")).to_have_count(0)

    draw_line(page)

    expect(page.locator("#guide .trace-done")).to_have_count(1)
    after = saved_state(page)
    assert after["day"]["done"] == ["一"]
    assert after["mastered"] == ["一"]
    assert after["xp"] == 10

    page.reload()
    expect(page.locator(".pill.xp")).to_contain_text("10 XP")
    expect(tile).to_contain_text("✓")
