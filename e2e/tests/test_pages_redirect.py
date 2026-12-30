from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

REDIRECT_PAGE = Path(__file__).resolve().parents[2] / "pages-redirect" / "index.html"
OLD_SITE = "https://misaki-inoue.github.io/kanjisurasura/"
NEW_SITE = "https://kanjisurasura.com/"


@pytest.mark.parametrize("path", ["", "old/deep/link?from=bookmark#top"])
def test_old_address_redirects_to_the_new_site(page: Page, path: str) -> None:
    redirect_html = REDIRECT_PAGE.read_text(encoding="utf-8")
    page.route(
        f"{OLD_SITE}**",
        lambda route: route.fulfill(content_type="text/html", body=redirect_html),
    )
    page.route(
        NEW_SITE,
        lambda route: route.fulfill(content_type="text/html", body="<h1>New site</h1>"),
    )
    page.goto(f"{OLD_SITE}{path}", wait_until="commit")
    expect(page).to_have_url(NEW_SITE)
    expect(page.get_by_role("heading", name="New site")).to_be_visible()
