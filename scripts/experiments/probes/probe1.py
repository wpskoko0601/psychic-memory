# -*- coding: ascii -*-
import urllib.request, urllib.parse, ssl, time, sys
ctx = ssl._create_unverified_context()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"

def fetch(name, url, data=None, headers=None, marker=None, timeout=7):
    h = {"User-Agent": UA,"Accept": "*/*"}
    if headers: h.update(headers)
    req = urllib.request.Request(url, data=data, headers=h)
    t0 = time.time()
    try:
        r = urllib.request.urlopen(req, timeout=timeout, context=ctx)
        body = r.read(300000)
        el = (time.time()-t0)*1000.0
        txt = body[:6000].decode("utf-8", "ignore")
        ok = (marker in txt) if marker else "-"
        print("%-20s OK  %7.0fms %8dB code=%s marker=%s" % (name, el, len(body), r.getcode(), ok))
    except Exception as e:
        el = (time.time()-t0)*1000.0
        print("%-20s ERR %7.0fms %s: %s" % (name, el, type(e).__name__, str(e)[:110]))
    sys.stdout.flush()

# 1) cninfo
cn_data = urllib.parse.urlencode({"pageNum":"1","pageSize":"30","column":"szse","tabName":"fulltext",
    "stock":"600519,gssz0600519","seDate":"2024-01-01~2024-03-31","isHLtitle":"true"}).encode()
fetch("cninfo_ann_POST","http://www.cninfo.com.cn/new/hisAnnouncement/query",data=cn_data,
    headers={"Referer":"http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search",
             "Content-Type":"application/x-www-form-urlencoded"},marker="announcement")
fetch("cninfo_stock.json","http://www.cninfo.com.cn/new/data/szse_stock.json",marker="600519")
fetch("cninfo_home","http://www.cninfo.com.cn/new/index",marker="cninfo")

# 2) exchanges / index
fetch("sse_home","http://www.sse.com.cn/")
fetch("szse_home","http://www.szse.cn/")
fetch("szse_ann_api","http://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=-JSON&CATALOGID=1803_cxda&TABKEY=tab1&PAGENO=1",marker="metadata")
fetch("csindex_home","https://www.csindex.com.cn/")
fetch("csindex_cons","https://csi-web-dev.oss-cn-shanghai-finance-1-pub.aliyuncs.com/static/html/csindex/public/uploads/file/autofile/cons/000300cons.xls")

# 3) sina
fetch("sina_hq","http://hq.sinajs.cn/list=sh600519",headers={"Referer":"https://finance.sina.com.cn"},marker="hq_str")
fetch("sina_kline_api","http://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=sh600519&scale=240&ma=no&datalen=10",marker="day")
fetch("sina_fin_guide","http://money.finance.sina.com.cn/corp/go.php/vFD_FinancialGuideLine/stockid/600519/ctrl/2024/displaytype/4.phtml",marker="</table>")
fetch("sina_bonus","http://money.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/600519.phtml",marker="</table>")
fetch("sina_holder","http://money.finance.sina.com.cn/corp/go.php/vCI_StockHolder/stockid/600519.phtml",marker="</table>")
fetch("sina_forecast","http://vip.stock.finance.sina.com.cn/corp/go.php/vFD_FinanceSummary/stockid/600519.phtml",marker="</table>")

# 4) tencent
fetch("tencent_q","http://qt.gtimg.cn/q=sh600519",marker="~")
fetch("tencent_kline","http://web.ifza.gtimg.cn/appstock/app/fqkline/get?param=sh600519,day,,,10,qfq",marker="qfqday")

# 5) eastmoney (expected blocked)
fetch("em_push2his","http://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600519&fields1=f1&fields2=f51,f53&klt=101&fqt=1&end=20500101&lmt=5")
fetch("em_datacenter_web","http://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_PUBLIC_OP_NEWPREDICT&columns=ALL&pageSize=5&pageNumber=1",marker="result")
fetch("em_datacenter","http://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_F10_MAINDATA&columns=ALL&pageSize=5",marker="result")
fetch("em_quote","http://quote.eastmoney.com/sh600519.html")
fetch("em_f10","http://f10.eastmoney.com/f10_v2/FinanceAnalysis.aspx?code=SH600519")

# 6) others
fetch("netease_kline","http://quotes.money.163.com/service/chddata.html?code=0600519&start=20240101&end=20240201",marker="600519")
fetch("netease_f10","http://quotes.money.163.com/f10/zycwzb_600519.html",marker="600519")
fetch("ths_basic","http://basic.10jqka.com.cn/600519/finance.html")
fetch("ths_data","http://data.10jqka.com.cn/")
fetch("xueqiu_home","https://xueqiu.com/")
print("DONE")
