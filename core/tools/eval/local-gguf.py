"""JSON-lines transport for an isolated CPU/Metal llama.cpp evaluation. No network."""
import json
import sys
import time

from llama_cpp import Llama, LlamaGrammar

model = Llama(model_path=sys.argv[1], n_ctx=3072, n_batch=128, seed=42,
              n_threads=4, n_gpu_layers=-1, verbose=False)
for line in sys.stdin:
    try:
        request = json.loads(line)
        grammar = LlamaGrammar.from_json_schema(json.dumps(request["schema"]), verbose=False)
        started = time.monotonic()
        result = model.create_chat_completion(messages=request["messages"], grammar=grammar,
                                              temperature=0, seed=42, max_tokens=request["limit"])
        print(json.dumps({"text": result["choices"][0]["message"]["content"], "usage": result["usage"],
                          "latencyMs": round((time.monotonic() - started) * 1000)}), flush=True)
    except Exception as error:
        print(json.dumps({"error": str(error)}), flush=True)
