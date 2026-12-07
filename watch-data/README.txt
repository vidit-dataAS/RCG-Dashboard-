RCG Dashboard — auto-sync folder

Drop (or keep editing) your .xlsx files inside these subfolders. Each save
is imported into the dashboard automatically within a few seconds:

  performance/          -> Performance workbook (RCG INTERS + 3X + NET AMOUNT sheets)
  yep-vs-nifty/         -> Rising_YEP_vs_Nifty_Cumulative_Performance.xlsx (Daily Data sheet)
  position/             -> Position file (SUMMERY sheet)
  max-upside-downside/  -> Max Upside/Downside (Sheet1)
  rcg-alpha-nav/        -> RCG Alpha NAV (RIP 3X + RIP NET sheets)
  strategy/<Name>/      -> Strategy Day-Wise P&L. The <Name> subfolder is the
                           strategy name, e.g. strategy/3 Red Candle/file.xlsx

Filenames do not matter — the subfolder decides the dataset. One workbook
per subfolder is enough; you can keep editing the same file in place.