# -*- coding: ascii -*-
import json, os, ssl, sys, time, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
ctx = ssl._create_unverified_context()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
Q = chr(39)
CN = "".join(chr(c) for c in (0x91CF, 0x5316, 0x7CFB, 0x7EDF))
ROOT = "D:" + chr(92) + CN
EXP = os.path.join(ROOT, "logs", "exp")
CACHE = os.path.join(EXP, "fund_cache.json")
EM = "https://datacenter-web.eastmoney.com/api/data/v1/get"

def em_get(report, filt, sort=None, page=1, size=200, tries=3):
    q = {"source":"WEB","client":"WEB","reportName":report,"columns":"ALL", "pageNumber":str(page),"pageSize":str(size)}
    if filt: q["filter"] = filt
    if sort:
        q["sortColumns"] = sort[0]; q["sortTypes"] = str(sort[1])
    url = EM + "?" + urllib.parse.urlencode(q)
    last = None
    for _ in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent":UA, "Referer":"https://data.eastmoney.com/"})
            r = urllib.request.urlopen(req, timeout=15, context=ctx)
            d = json.loads(r.read(3000000).decode("utf-8", "ignore"))
            res = d.get("result") or {}
            return res.get("data") or []
        except Exception as e:
            last = "%s: %s" % (type(e).__name__, str(e)[:80]); time.sleep(0.8)
    raise RuntimeError(last)

def pick(row, keys):
    return {k: row.get(k) for k in keys if k in row}

YJBB = ["NOTICE_DATE","REPORTDATE","YSTZ","SJLTZ","WEIGHTAVG_ROE","PARENT_NETPROFIT","BASIC_EPS","XSMLL","TOTAL_OPERATE_INCOME"]
YJYG = ["NOTICE_DATE","REPORT_DATE","PREDICT_TYPE","PREDICT_FINANCE","PREDICT_AMT_LOWER","PREDICT_AMT_UPPER", "ADD_AMP_LOWER","ADD_AMP_UPPER","PREDICT_RATIO_LOWER","PREDICT_RATIO_UPPER","INCREASE_JZ", "FORECAST_STATE","IS_LATEST","PREDICT_CONTENT","CHANGE_REASON_EXPLAIN"]
FHPS = ["NOTICE_DATE","PLAN_NOTICE_DATE","REPORT_DATE","EQUITY_RECORD_DATE","EX_DIVIDEND_DATE","BONUS_RATIO", "DIVIDENT_RATIO","IT_RATIO","IMPL_PLAN_PROFILE","ASSIGN_PROGRESS","PRETAX_BONUS_RMB"]

def fetch_code(code):
    out = {"code": code}
    f1 = '(SECURITY_CODE="' + code + '")(REPORTDATE>=' + Q + '2023-03-31' + Q + ')'
    out["yjbb"] = [pick(r, YJBB) for r in em_get("RPT_LICO_FN_CPD", f1, sort=("REPORTDATE", -1))]
    f2 = '(SECURITY_CODE="' + code + '")(NOTICE_DATE>=' + Q + '2023-06-01' + Q + ')'
    out["yjyg"] = [pick(r, YJYG) for r in em_get("RPT_PUBLIC_OP_NEWPREDICT", f2, sort=("NOTICE_DATE", -1))]
    out["fhps"] = [pick(r, FHPS) for r in em_get("RPT_SHAREBONUS_DET", f2, sort=("NOTICE_DATE", -1))]
    return out

def safe(code):
    try:
        return fetch_code(code)
    except Exception as e:
        return {"code": code, "err": "%s: %s" % (type(e).__name__, str(e)[:80])}

def main():
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    dump_sample = len(sys.argv) > 2 and sys.argv[2] == "sample"
    data = json.load(open(os.path.join(EXP, "bars_cache.json"), encoding="utf-8"))
    codes = sorted(data["bars"].keys())
    if limit: codes = codes[:limit]
    cache = {}
    if os.path.exists(CACHE):
        try: cache = json.load(open(CACHE, encoding="utf-8"))
        except Exception: cache = {}
    todo = [c for c in codes if c not in cache]
    print("codes=%d todo=%d" % (len(codes), len(todo)))
    sys.stdout.flush()
    t0 = time.time()
    done = 0
    errs = []
    with ThreadPoolExecutor(max_workers=6) as ex:
        for res in ex.map(safe, todo):
            if "err" in res:
                errs.append(res["code"] + " " + res["err"]); continue
            cache[res["code"]] = {"yjbb": res["yjbb"], "yjyg": res["yjyg"], "fhps": res["fhps"]}
            done += 1
            if dump_sample and done <= 2:
                print("SAMPLE %s" % json.dumps(res, ensure_ascii=True)[:1500])
                sys.stdout.flush()
            if done % 25 == 0:
                json.dump(cache, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False)
                print("progress %d/%d %.0fs" % (done, len(todo), time.time()-t0)); sys.stdout.flush()
    json.dump(cache, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False)
    n_yjbb = sum(len(v["yjbb"]) for v in cache.values())
    n_yjyg = sum(len(v["yjyg"]) for v in cache.values())
    n_fhps = sum(len(v["fhps"]) for v in cache.values())
    print("DONE codes_cached=%d rows yjbb=%d yjyg=%d fhps=%d errs=%d %.0fs" % (len(cache), n_yjbb, n_yjyg, n_fhps, len(errs), time.time()-t0))
    if errs: print("ERRS " + " | ".join(errs[:10]))

main()
