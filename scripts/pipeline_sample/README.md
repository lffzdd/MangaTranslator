# Sample page for 「翻译是怎么做的」

`build_pipeline_sample.py` runs one page through the engine and writes each
step's output to `front/public/pipeline-sample/`.

The page is Pepper&Carrot episode 6 ("The Potion Contest"), page 5, Japanese
edition, by David Revoy, CC-BY 4.0, https://www.peppercarrot.com.
Japanese translation by guruguru; the Chinese text in `translations.json` is
the official Chinese translation by Ran Zhuang (same licence).

Source image:
https://www.peppercarrot.com/0_sources/ep06_The-Potion-Contest/low-res/ja_Pepper-and-Carrot_by-David-Revoy_E06P05.jpg

    .venv/bin/python scripts/build_pipeline_sample.py \
        --image ja_Pepper-and-Carrot_by-David-Revoy_E06P05.jpg \
        --models <models dir> \
        --translations scripts/pipeline_sample/translations.json \
        --credits scripts/pipeline_sample/credits.json
