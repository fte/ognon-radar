"""Public seed metrics. Never store search terms or visited page paths."""
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


class SeedHistory:
    def __init__(self, path, urls, names):
        self.path = path
        self.names = {url: names.get(url) or urlsplit(url).hostname for url in urls}
        self.by_host = {urlsplit(url).hostname: url for url in self.names}
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS seed_checks (
                    url TEXT, checked REAL, up INTEGER, elapsed_ms INTEGER
                );
                CREATE INDEX IF NOT EXISTS seed_checked ON seed_checks(checked);
                CREATE TABLE IF NOT EXISTS seed_crawls (
                    url TEXT PRIMARY KEY, crawled REAL
                );
            """)

    def save_checks(self, checks):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM seed_checks WHERE checked < ?", (time.time() - 86400,))
            db.executemany("INSERT INTO seed_checks VALUES (?, ?, ?, ?)", checks)

    def record_crawl(self, page):
        seed = self.by_host.get(urlsplit(page).hostname)
        if seed:
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("""
                    INSERT INTO seed_crawls VALUES (?, ?)
                    ON CONFLICT(url) DO UPDATE SET crawled = MAX(crawled, excluded.crawled)
                """, (seed, time.time()))

    def snapshot(self, interval):
        now = time.time()
        with closing(sqlite3.connect(self.path)) as db:
            crawls = dict(db.execute("SELECT url, crawled FROM seed_crawls"))
            checks = {row[0]: row[1:] for row in db.execute("""
                SELECT url, checked, up, elapsed_ms, AVG(up) OVER (PARTITION BY url)
                FROM seed_checks WHERE checked >= ? ORDER BY checked
            """, (now - 86400,))}
        sites = []
        counts = dict(up=0, down=0, unknown=0)
        for url, name in self.names.items():
            checked, up, elapsed, ratio = checks.get(url, (None,) * 4)
            status = "unknown"
            if checked and now - checked <= 2 * interval:
                status = "up" if up else "down"
            counts[status] += 1
            sites.append(dict(
                url=url, name=name, status=status,
                response_time_ms=elapsed if up else None,
                last_checked_at=datetime.fromtimestamp(checked, timezone.utc) if checked else None,
                last_successful_crawl_at=datetime.fromtimestamp(crawls[url], timezone.utc)
                if url in crawls else None,
                uptime_24h=round(100 * ratio, 2) if ratio is not None else None,
            ))
        return dict(total=len(sites), sites=sites, **counts)
