import json, glob, os, re, sys
R = sys.argv[1]
rows = []
for path in sorted(glob.glob(f"{R}/*.json")):
    name = os.path.basename(path)[:-5]
    m = re.fullmatch(r"(landfall|three|blender)-(720|1080)-(\d+|cold8)", name)
    if not m:
        continue
    try:
        d = json.load(open(path))
    except ValueError:
        continue  # still running
    if "ranges" not in d:
        continue
    frames = d["frames"][1] - d["frames"][0] + 1
    renders = [r["render_s"] for r in d["ranges"]]
    copies = [r["copy_s"] for r in d["ranges"]]
    machines = len(d["by_machine"])
    size = int(open(f"{R}/{name}.bytes").read()) if os.path.exists(f"{R}/{name}.bytes") else 0
    rows.append(dict(run=name, renderer=m[1], res=m[2], machines=machines, frames=frames, chunk=d["chunk"],
                     ranges=len(d["ranges"]), status=d["status"], wall=d["seconds"],
                     machine_s=round(sum(renders), 1), copy_avg=round(sum(copies) / len(copies), 1),
                     copy_max=max(copies), mb=round(size / 1e6)))
key = lambda r: (r["renderer"], int(r["res"]), 99 if r["machines"] == 0 else r["machines"], r["run"])
print("run\tmachines\tframes\tchunk\twall_s\tsum_range_s\tcopy_avg\tcopy_max\tMB\tstatus")
for r in sorted(rows, key=key):
    print(f"{r['run']}\t{r['machines']}\t{r['frames']}\t{r['chunk']}\t{r['wall']}\t{r['machine_s']}\t{r['copy_avg']}\t{r['copy_max']}\t{r['mb']}\t{r['status']}")
json.dump(rows, open(f"{R}/summary.json", "w"), indent=1)
