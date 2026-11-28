# -*- coding: utf-8 -*-
"""从 Edge/Chrome 的 localStorage LevelDB 里抢救历史值（只读，不写浏览器数据）。

【为什么需要它】
  2026-10-27 11:16 荐股记录被写成 1 条空记录、持仓台账被写成 0 笔。
  localStorage 在磁盘上是 LevelDB，被覆盖的旧值并不会立刻消失 ——
  它留在 .ldb（SStable）和 .log（WAL）的历史版本里，按写入先后能挖出来。
  本工具就是把这些版本全列出来，供人工确认哪一份是完整数据。

【关键：必须按 origin 分开】
  localStorage 按 origin 隔离，LevelDB 的 key 形如
      _<origin>\x00\x01<name>
  本机 http://127.0.0.1:8090 与线上 https://stockscope-85624.app.workbuddy.host
  在同一个库里各存一份，值完全不同。早期版本只按 key 结尾匹配，
  会把两个域的记录混在一起 ⇒ 挖出来的"最大一份"可能是别的域的。
  这里按 origin 分组，`--origin` 可只取一个域。

【只用标准库】snappy 解压与 sstable/WAL 解析都自带实现，不引入第三方包。

用法：
    python scripts/rescue_localstorage.py                    # 列所有 origin 的所有版本（摘要）
    python scripts/rescue_localstorage.py --origin 85624     # 只看线上那个域
    python scripts/rescue_localstorage.py --dump out/        # 每个版本落成 json，供人工挑
    python scripts/rescue_localstorage.py --db "<路径>"      # 指定 leveldb 目录
"""
import argparse
import glob
import json
import os
import re
import sys

# 三个会被写坏的业务 key
TARGETS = ("ss_recommend_logs", "ss_recommend_logs_bak", "ss_paper_account")

DEFAULT_DBS = [
    r"C:\Users\%s\AppData\Local\Microsoft\Edge\User Data\Default\Local Storage\leveldb",
    r"C:\Users\%s\AppData\Local\Google\Chrome\User Data\Default\Local Storage\leveldb",
]


def default_db():
    user = os.environ.get("USERNAME") or os.environ.get("USER") or ""
    for pat in DEFAULT_DBS:
        p = pat % user
        if os.path.isdir(p):
            return p
    return DEFAULT_DBS[0] % user


def varint(b, i):
    r = 0
    s = 0
    while i < len(b):
        c = b[i]
        i += 1
        r |= (c & 0x7F) << s
        if not c & 0x80:
            break
        s += 7
    return r, i


def snappy_decompress(data):
    i = 0
    n, i = varint(data, i)
    out = bytearray()
    while i < len(data):
        tag = data[i]
        i += 1
        kind = tag & 0x03
        if kind == 0:                       # literal
            ln = tag >> 2
            if ln < 60:
                ln += 1
            else:
                extra = ln - 59
                ln = int.from_bytes(data[i:i + extra], "little") + 1
                i += extra
            out += data[i:i + ln]
            i += ln
        else:                               # copy
            if kind == 1:
                ln = ((tag >> 2) & 0x07) + 4
                off = ((tag >> 5) << 8) | data[i]
                i += 1
            elif kind == 2:
                ln = (tag >> 2) + 1
                off = int.from_bytes(data[i:i + 2], "little")
                i += 2
            else:
                ln = (tag >> 2) + 1
                off = int.from_bytes(data[i:i + 4], "little")
                i += 4
            if off <= 0 or off > len(out):
                break
            start = len(out) - off
            for k in range(ln):
                out.append(out[start + k])
    return bytes(out[:n]) if n else bytes(out)


def read_block(buf, off, size):
    if off < 0 or size < 0 or off + size > len(buf):
        return b""
    raw = buf[off:off + size]
    # 压缩标记在块尾（off+size 处那一个字节），不在块头
    ctype = buf[off + size] if off + size < len(buf) else 0
    return snappy_decompress(raw) if ctype == 1 else raw


def block_entries(block):
    if not block:
        return []
    try:
        nrest = int.from_bytes(block[-4:], "little")
        end = len(block) - 4 - 4 * nrest
    except Exception:
        return []
    if end <= 0:
        return []
    i = 0
    key = b""
    out = []
    while i < end:
        try:
            shared, i = varint(block, i)
            nonshared, i = varint(block, i)
            vlen, i = varint(block, i)
        except Exception:
            break
        key = key[:shared] + block[i:i + nonshared]
        i += nonshared
        val = block[i:i + vlen]
        i += vlen
        out.append((key, val))
    return out


def sstable_pairs(path):
    with open(path, "rb") as f:
        buf = f.read()
    if len(buf) < 48:
        return []
    foot = buf[-48:]
    j = 0
    _, j = varint(foot, j)          # metaindex offset
    _, j = varint(foot, j)          # metaindex size
    ioff, j = varint(foot, j)
    isize, j = varint(foot, j)
    idx = read_block(buf, ioff, isize)
    pairs = []
    for _k, v in block_entries(idx):
        if len(v) < 2:
            continue
        o, p = varint(v, 0)
        s, p = varint(v, p)
        pairs.extend(block_entries(read_block(buf, o, s)))
    return pairs


def wal_pairs(path):
    with open(path, "rb") as f:
        b = f.read()
    i = 0
    pairs = []
    while i + 7 <= len(b):
        ln = int.from_bytes(b[i + 4:i + 6], "little")
        typ = b[i + 6]
        if ln == 0 or i + 7 + ln > len(b):
            i += 1
            continue
        rec = b[i + 7:i + 7 + ln]
        i += 7 + ln
        if typ not in (1, 2):           # 1=full, 2=first
            continue
        try:
            j = 12                       # 12 = WriteBatch header(seq 8 + count 4)
            while j < len(rec):
                kt = rec[j]
                j += 1
                klen, j = varint(rec, j)
                key = rec[j:j + klen]
                j += klen
                vlen, j = varint(rec, j)
                val = rec[j:j + vlen]
                j += vlen
                if kt == 1:              # 1=put
                    pairs.append((key, val))
        except Exception:
            continue
    return pairs


def decode(val):
    if not val:
        return ""
    enc = val[:1]
    body = val[1:]
    if enc == b"\x00":
        return body.decode("utf-16-le", "ignore")
    return body.decode("latin1", "ignore")


def parse_key(key):
    """`_<origin>\\x00\\x01<name>` -> (origin, name)；认不出就返回 (None, None)。"""
    try:
        text = key.decode("latin1")
    except Exception:
        return None, None
    m = re.match(r"^_(.+?)\x00\x01(.+)$", text, re.S)
    if not m:
        return None, None
    return m.group(1), m.group(2)


def collect(db):
    """遍历库里所有文件，返回 {(origin, name): [(文件名, 文本), ...]}"""
    got = {}
    files = sorted(glob.glob(os.path.join(db, "*.ldb"))) + \
        sorted(glob.glob(os.path.join(db, "*.log")))
    for f in files:
        name = os.path.basename(f)
        try:
            pairs = sstable_pairs(f) if f.endswith(".ldb") else wal_pairs(f)
        except Exception as exc:
            print("[skip] %s %s" % (name, exc), file=sys.stderr)
            continue
        for key, val in pairs:
            origin, kname = parse_key(key)
            if not kname or not kname.endswith(TARGETS):
                continue
            txt = decode(val)
            if not (txt.startswith("[") or txt.startswith("{")):
                continue
            got.setdefault((origin or "?", kname), []).append((name, txt))
    return got


def summarize(got):
    for (origin, kname), items in sorted(got.items()):
        uniq = {}
        for fn, txt in items:
            uniq.setdefault(txt, fn)
        print("=" * 78)
        print("%s  ·  %s" % (origin, kname))
        print("  版本数 %d（去重后 %d）" % (len(items), len(uniq)))
        for txt, fn in sorted(uniq.items(), key=lambda kv: -len(kv[0]))[:5]:
            head = txt[:160].replace("\n", " ")
            print("   [%s] 长度 %d  %s" % (fn, len(txt), head))


def dump(got, outdir):
    os.makedirs(outdir, exist_ok=True)
    n = 0
    for (origin, kname), items in got.items():
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", origin)
        seen = set()
        for fn, txt in items:
            if txt in seen:
                continue
            seen.add(txt)
            stamp = re.sub(r"\D", "", fn)[:6] or "x"
            path = os.path.join(outdir, "%s__%s__%s.json" % (safe, kname, stamp))
            with open(path, "w", encoding="utf-8") as f:
                f.write(txt)
            n += 1
    print("已落盘 %d 份到 %s" % (n, outdir))


def main():
    ap = argparse.ArgumentParser(description="从 localStorage LevelDB 抢救历史值（只读）")
    ap.add_argument("--db", default=None, help="leveldb 目录，默认自动找 Edge，其次 Chrome")
    ap.add_argument("--origin", default=None, help="只保留 origin 含此子串的记录，如 85624")
    ap.add_argument("--dump", default=None, help="把每个版本写成 json 到这个目录")
    args = ap.parse_args()

    db = args.db or default_db()
    if not os.path.isdir(db):
        print("找不到 leveldb 目录：%s" % db, file=sys.stderr)
        return 2
    print("读取（只读）：%s" % db)

    got = collect(db)
    if args.origin:
        got = {k: v for k, v in got.items() if args.origin in (k[0] or "")}
    if not got:
        print("没挖到目标 key 的任何版本 —— 可能已被压缩清理，或这个 profile 里没有该 origin。")
        return 1

    summarize(got)
    if args.dump:
        dump(got, args.dump)
    return 0


if __name__ == "__main__":
    sys.exit(main())
