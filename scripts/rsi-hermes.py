"""Run the installed Hermes Holographic plugin itself with an empty offline profile."""
import json
import os
from pathlib import Path
import sys

output = Path.cwd()
if Path(os.environ["HERMES_HOME"]).resolve() != output or any(output.iterdir()):
    raise ValueError("Expected an empty isolated profile")
os.environ.clear()
os.environ.update(HOME=str(output), HERMES_HOME=str(output))

from store import MemoryStore
from retrieval import FactRetriever

payload = json.load(sys.stdin)
with MemoryStore() as store:
    for content in payload["facts"]:
        store.add_fact(content)
with MemoryStore() as store:
    retriever = FactRetriever(store)
    print(json.dumps({
        "hrr_weight": retriever.hrr_weight,
        "hits": [[row["content"] for row in retriever.search(q, limit=4)] for q in payload["queries"]],
    }))
