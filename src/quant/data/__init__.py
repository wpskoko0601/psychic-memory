# -*- coding: utf-8 -*-
"""数据层（沿用方案 3.1 的叫法）。

这一层只干一件事：把市场数据规规矩矩收进来、存好、并且标明「这是哪一天的哪一版」。
不产生任何买卖建议。

本目录应放的文件（按《接手说明.md》归位）
----------------------------------------
    trade_calendar.py          交易日历表维护（方案 3.1 步骤 1）
    daily_snapshot.py          每日数据快照（方案 3.1 步骤 6）
    data_layer_schema.sql      建表语句
    verify_data_layer.py       数据层自检脚本（17 条判据）
    接入说明.md                数据层的接入说明
    trade_calendar_holidays.csv 离线兜底用的节假日表
    run_daily_data_layer.bat   双击即可跑当天的数据层
    verify_report.txt          最近一次自检的输出记录

硬性约定（务必遵守，否则会出错）
--------------------------------
1. trade_calendar.py 与 daily_snapshot.py 必须放在同一个目录里，不能分开放；
2. 日期一律查表，禁止用「自然日 +1」推算交易日；
3. 数据库默认 data/quant_data.db，可用环境变量 QS_DB_PATH 覆盖。

当前状态：以上文件尚未归位，本目录目前只有这个 __init__.py。
"""
