# -*- coding: ascii -*-
import urllib.request, urllib.parse, ssl, json, time, sys
ctx = ssl._create_unverified_context()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"

def get(url, headers=None, timeout=10):
    h = {"User-Agent": UA, "Accept": "*/*"}
    if headers: h.update(headers)
    req = urllib.request.Request(url, headers=h)
    t0 = time.time()
    try:
        r = urllib.request.urlopen(req, timeout=timeout, context=ctx)
        body = r.read(600000)
        return r.getcode(), body, (time.time()-t0)*1000.0, None
    except Exception as e:
        return None, b"", (time.time()-t0)*1000.0, "%s: %s" % (type(e).__name__, str(e)[:100])

EM = "https://datacenter-web.eastmoney.com/api/data/v1/get?source=WEB&client=WEB"

def em(report, extra="", label=None):
    url = EM + "&reportName=" + report + "&columns=ALL&pageNumber=1&pageSize=3" + extra
    code, body, el, err = get(url)
    name = label or report
    if err:
        print("[%s] ERR %.0fms %s" % (name, el, err)); sys.stdout.flush(); return
    try:
        d = json.loads(body.decode("utf-8", "ignore"))
    except Exception as e:
        print("[%s] bad json %.0fms %dB %s" % (name, el, len(body), body[:160])); sys.stdout.flush(); return
    res = d.get("result")
    if not res:
        print("[%s] OK but no result: %s" % (name, str(d)[:200])); sys.stdout.flush(); return
    rows = res.get("data") or []
    print("[%s] OK %.0fms rows=%s pages=%s count=%s" % (name, el, len(rows), res.get("pages"), res.get("count")))
    if rows:
        r0 = rows[0]
        ks = sorted(r0.keys())
        print("   keys(%d): %s" % (len(ks), ",".join(ks[:40])))
        for k in ("SECURITY_CODE","SECURITY_NAME_ABBR","REPORTDATE","NOTICE_DATE","REPORT_DATE","FORECASTTYPE","UPDATE_DATE","EQUITY_RECORD_DATE"):
            if k in r0: print("   %s=%s" % (k, str(r0[k])[:40]))
    sys.stdout.flush()

code, body, el, err = get("http://www.cninfo.com.cn/new/data/szse_stock.json")
print("[cninfo_stock.json] code=%s bytes=%d err=%s head=%s" % (code, len(body), err, body[:120]))

code, body, el, err = get("http://www.cninfo.com.cn/new/hisAnnouncement/query")
print("[cninfo_ann_GET] code=%s bytes=%d body=%s" % (code, len(body), body[:300]))

d = urllib.parse.urlencode({"pageNum":"1","pageSize":"5","column":"szse","tabName":"fulltext","stock":"600519,gssz0600519","seDate":"2024-01-01~2024-03-31","isHLtitle":"true"}).encode()
req = urllib.request.Request("http://www.cninfo.com.cn/new/hisAnnouncement/query", data=d, headers={"User-Agent":UA,"Content-Type":"application/x-www-form-urlencoded","Referer":"http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search"})
try:
    r = urllib.request.urlopen(req, timeout=10, context=ctx); b = r.read(200000)
    print("[cninfo_ann_POST_body] %dB %s" % (len(b), b[:600]))
except Exception as e:
    print("[cninfo_ann_POST_body] ERR", e)

time.sleep(1)
em("RPT_LICO_FN_CPD", "&sortColumns=REPORTDATE&sortTypes=-1", "yield_latest")
em("RPT_LICO_FN_CPD", "&filter=" + urllib.parse.quote('(SECURITY_CODE="600519")') + "&sortColumns=REPORTDATE&sortTypes=1", "yield_600519_earliest")
em("RPT_PUBLIC_OP_NEWPREDICT", "&sortColumns=NOTICE_DATE&sortTypes=-1", "forecast_latest")
em("RPT_PUBLIC_OP_NEWPREDICT", "&sortColumns=NOTICE_DATE&sortTypes=1", "forecast_earliest")
em("RPT_SHAREBONUS_DET", "&sortColumns=NOTICE_DATE&sortTypes=-1", "bonus_latest")
em("RPT_SHAREBONUS_DET", "&sortColumns=NOTICE_DATE&sortTypes=1", "bonus_earliest")
em("RPT_F10_EH_HOLDERNUM", "&sortColumns=END_DATE&sortTypes=-1", "holdernum_latest")
em("RPT_F10_EH_FREEHOLDERS", "", "freeholder")

code, body, el, err = get("http://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh600519,day,,,10,qfq")
print("[tencent_kline_retry] code=%s bytes=%d err=%s head=%s" % (code, len(body), err, body[:120]))
code, body, el, err = get("http://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=sh600519,day,,,10,qfq")
print("[tencent_proxy_kline] code=%s bytes=%d err=%s head=%s" % (code, len(body), err, body[:120]))
print("DONE2")
