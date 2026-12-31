"""
Configuration management for DarkWeb API.
All settings are loaded from YAML configuration file.
"""
import os
import yaml
from pathlib import Path
from typing import List


class Settings:
    """Application settings loaded from YAML config file."""
    
    def __init__(self, config_path: str = "config.yaml"):
        """
        Load configuration from YAML file.
        
        Args:
            config_path: Path to YAML config file
        """
        config_file = Path(config_path).resolve()

        if not config_file.exists():
            raise FileNotFoundError(f"Config file not found: {config_path}")

        base_dir = config_file.parent
        
        with open(config_file, 'r') as f:
            config = yaml.safe_load(f)
        
        # API Configuration
        api_config = config.get('api', {})
        self.api_title: str = api_config.get('title', 'DarkWeb Search API')
        self.api_version: str = api_config.get('version', '1.0.0')
        self.api_description: str = api_config.get('description', 'REST API for searching .onion sites')
        self.api_host: str = api_config.get('host', '0.0.0.0')
        self.api_port: int = api_config.get('port', 8000)
        
        # Tor Configuration
        tor_config = config.get('tor', {})
        # Prefer TOR_PROXY / TOR_CONTROL_HOST env vars. The scripts/container
        # backend sets them to tor's real IP because Apple's vmnet network does
        # not resolve container names; the `tor:9050` YAML default only works
        # under Docker's embedded DNS. Falls back to the YAML value otherwise.
        self.tor_proxy: str = os.getenv('TOR_PROXY', '') or tor_config.get('proxy', 'socks5h://tor:9050')
        self.tor_check_url: str = tor_config.get('check_url', 'https://check.torproject.org/')
        self.tor_control_host: str = os.getenv('TOR_CONTROL_HOST', '') or tor_config.get('control_host', 'tor')
        self.tor_control_port: int = tor_config.get('control_port', 9051)
        # Prefer TOR_CONTROL_PASSWORD env var (set in docker-compose.yml).
        # Falls back to config value — which should be kept empty in tracked files.
        self.tor_control_password: str = os.getenv('TOR_CONTROL_PASSWORD', '') or tor_config.get('control_password', '')
        
        # Crawling Configuration
        crawl_config = config.get('crawling', {})
        self.crawl_delay: int = crawl_config.get('delay', 7)
        self.default_max_depth: int = crawl_config.get('max_depth', 2)
        self.default_max_pages: int = crawl_config.get('max_pages', 50)
        self.default_max_results: int = crawl_config.get('max_results', 10)
        self.default_timeout: int = crawl_config.get('timeout', 30)
        # Older configs use plain URLs without a display name.
        self.seed_urls: List[str] = []
        self.seed_names: dict[str, str] = {}
        for seed in crawl_config.get('seed_urls') or []:
            if isinstance(seed, str):
                self.seed_urls.append(seed)
            else:
                self.seed_urls.append(seed['url'])
                self.seed_names[seed['url']] = seed['name']
        
        # Retry Configuration
        retry_config = config.get('retry', {})
        self.retry_count: int = retry_config.get('count', 3)
        self.backoff_factor: int = retry_config.get('backoff_factor', 4)
        
        # Security
        security_config = config.get('security', {})
        self.user_agent: str = security_config.get(
            'user_agent',
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        )
        self.api_key: str = security_config.get('api_key', '')
        # Networks whose X-Real-IP / X-Forwarded-For we are willing to believe.
        # Empty list = default heuristic (loopback + RFC1918 + IPv6 ULA/link-local).
        # Set it explicitly to narrow the trust boundary (e.g. ["127.0.0.1/32"])
        # or to declare proxies living outside private space.
        self.trusted_proxies: List[str] = security_config.get('trusted_proxies', [])
        
        # CORS
        cors_config = config.get('cors', {})
        self.cors_origins: List[str] = cors_config.get('origins', ['*'])

        # Onion-Location
        self.onion_location: str = config.get('onion_location', '')

        def resolve_path(raw: str) -> str:
            p = Path(raw)
            return str(p if p.is_absolute() else base_dir / p)

        # Job Queue
        jobs_config = config.get('jobs', {})
        self.job_max_workers: int = jobs_config.get('max_workers', 2)
        self.job_db_path: str = resolve_path(jobs_config.get('db_path', 'data/jobs.db'))

        # Webhook
        webhook_config = config.get('webhook', {})
        self.webhook_max_attempts: int = webhook_config.get('max_attempts', 3)
        self.webhook_retry_delay: int = webhook_config.get('retry_delay', 5)
        self.webhook_timeout: float = webhook_config.get('timeout', 10)
        self.webhook_db_path: str = resolve_path(webhook_config.get('db_path', 'data/webhooks.db'))
        self.webhook_allow_insecure_urls: bool = webhook_config.get('allow_insecure_urls', False)

        # Rate Limiting
        rate_config = config.get('rate_limiting', {})
        self.rate_limit_default: list = rate_config.get('default_limits', ['120/minute'])
        self.rate_limit_storage_uri: str = rate_config.get('storage_uri', 'memory://')

        # Capture
        capture_config = config.get('capture', {})
        self.capture: dict = capture_config  # kept for backward compat with warc_provider
        self.capture_backend: str = capture_config.get('backend', 'warc')
        self.capture_output_dir: str = resolve_path(capture_config.get('output_dir', 'data/captures'))
        self.capture_max_pages: int = capture_config.get('max_pages', 50)
        self.capture_max_size_mb: int = capture_config.get('max_size_mb', 500)

        # SERP reachability probing (per search-results page)
        serp_config = config.get('serp_probing', {})
        self.serp_probe_budget: float = serp_config.get('budget_seconds', 6.0)
        self.serp_probe_connect_timeout: float = serp_config.get('connect_timeout', 5.0)
        self.serp_probe_max_workers: int = serp_config.get('max_workers', 5)

        # Seed URL health manager
        seed_config = config.get('seed_health', {})
        self.seed_refresh_interval: int = seed_config.get('refresh_interval', 900)


# Global settings instance
settings = Settings(os.getenv('APP_CONFIG_PATH', 'config.yaml'))
