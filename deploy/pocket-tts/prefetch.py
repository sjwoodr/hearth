"""Downloads what hearth's Pocket TTS servers use, at image build time: the English and French models
and the catalog voices hearth offers (server/pocket-tts.ts, CATALOG). Each language model has its own copy
of every catalog voice (languages/<language>/embeddings/<voice>.safetensors), so each voice is loaded
through each model; loading it once downloads it."""

from pocket_tts import TTSModel

# Only CC BY 4.0 and CC0 voices (see NOTICE): the catalog's Cosette and Jean (CC BY-NC recordings) are never
# fetched, so they aren't in the image. alba and estelle are also the servers' own defaults, loaded at start.
VOICES = [
    "eve", "jane", "fantine", "mary", "anna", "vera", "alba", "azelma", "eponine", "caro_davy",
    "marius", "javert", "charles", "paul", "george", "michael", "bill_boerst", "peter_yearsley",
    "stuart_bell", "estelle",
]

for language in ("english", "french"):
    model = TTSModel.load_model(language=language)
    for voice in VOICES:
        model.get_state_for_audio_prompt(voice)
    print(f"{language}: {len(VOICES)} voices ready", flush=True)
