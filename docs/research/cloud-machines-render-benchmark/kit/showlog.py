import json, sys
for path in sys.argv[1:]:
    text = open(path).read()
    body = text.split("--- stdout\n", 1)[1].split("\n--- stderr\n", 1)[0]
    try:
        d = json.loads(body)
        print(f"== {path.rsplit('/',1)[-1]}: exit {d.get('exitCode')}, {d.get('startedAt')} -> {d.get('finishedAt')}")
        print(d.get("stdout", "")[-1200:]); print(d.get("stderr", "")[-600:])
    except ValueError:
        print(text[-1500:])
