import json
from decimal import Decimal as D
from pathlib import Path
import runpy
import tempfile
import unittest

m=runpy.run_path(str(Path(__file__).with_name('lighter-funding.py')))
daily=m['daily']
start,h=m['START'],m['HOUR']


class CheckFunding(unittest.TestCase):
    def test_complete_days(self):
        self.assertEqual(daily([(t,D('.25'),4) for t in range(start,start+168*h,4*h)]),[D('1.5')]*7)

    def test_missing_duplicate_and_interval(self):
        rows=[(start+i*h,D(1),1) for i in range(24)]
        for data in [rows[:-1],rows+rows[:1],rows[1:]+[(start,D(1),4)],rows[1:]+[(start+60001,D(1),1)]]:
            with self.assertRaises(ValueError):
                daily(data,start,1)

    def test_shifted_roll(self):
        rows=[(start+i*h,D(1),8) for i in (8,16,24)]
        self.assertEqual(daily(rows,start+6*h,1),[D(3)])

    def test_units_and_direction(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            data={
                'L':{'fundings':[{'timestamp':start//1000,'direction':'short','rate':'0.01'}]},
                'E':{'data':[{'T':start,'f':'-0.0001'}]},
                'G':{'result':[{'funding_time':str(start*10**6),'funding_rate':'-0.01','funding_interval_hours':1}]},
                'A':[{'fundingTime':start,'fundingRate':'-0.0001'}]}
            for v,r in data.items():
                (base/f'{v}-X.json').write_text(json.dumps(r))
                self.assertEqual(list(m['history'](base,v,'X',1)),[(start,D(-1),1)])


if __name__=='__main__':
    unittest.main()
