"""Explicit model preparation, run at build time or by the host administrator."""
from pathlib import Path
from realtime.config import Settings


def main():
    from faster_whisper.utils import download_model
    settings = Settings()
    cache = Path(settings.whisper_cache_dir or "models")
    cache.mkdir(parents=True, exist_ok=True)
    for model in dict.fromkeys([settings.whisper_model, settings.whisper_model_multi]):
        download_model(model, output_dir=str(cache / model))
        print(f"Prepared speech recognition model: {model}")


if __name__ == "__main__":
    main()
