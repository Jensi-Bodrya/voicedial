#!/bin/sh
set -eu
# Use the same interpreter for installation, model warmup and preparation.
PYTHON="$VERCEL_PYTHON_VENV_PATH/bin/python"
export PYTHONPATH="$(pwd)/src${PYTHONPATH:+:$PYTHONPATH}"

# Hosted speech is the default. Whisper's native dependencies and the base +
# small models push the Python function past Vercel's standard 500 MB limit.
# Only bundle them when this deployment explicitly enables local speech.
case "${FEATURE_FREE_SPEECH:-false}" in
  1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) FREE_SPEECH=true ;;
  0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) FREE_SPEECH=false ;;
  *) echo 'FEATURE_FREE_SPEECH must be a boolean' >&2; exit 1 ;;
esac
if [ "$FREE_SPEECH" = true ]; then
  uv pip install --python "$PYTHON" '.[free-speech]'
else
  uv pip install --python "$PYTHON" .
fi
# Only the model assets and native inference library are used. Avoid pulling
# Torch and offline media-editing dependencies into the live audio runtime.
uv pip install --python "$PYTHON" --no-deps silero-vad==6.2.1 pyrnnoise==0.4.3
"$PYTHON" -c 'from realtime.neural_audio import warm_audio_models; warm_audio_models()'
# Download during the build, never during a customer call. The includeFiles
# pattern in vercel.json adds these local model directories to the function.
if [ "$FREE_SPEECH" = true ]; then
  WHISPER_CACHE_DIR=models "$PYTHON" -m realtime.prepare_free_speech
else
  echo 'Hosted speech build: skipping local Whisper dependencies and models.'
fi

