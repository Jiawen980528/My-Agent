import unittest
import asyncio
import time

from app.api import myagent_bridge
from app.api.myagent_bridge import _local_board_catalog


class BoardCatalogFallbackTests(unittest.TestCase):
    def test_compound_semiconductor_search_expands_to_verified_aliases(self):
        items = _local_board_catalog("半导体设备材料")
        self.assertEqual([item["code"] for item in items], ["BK1325", "BK1326"])
        self.assertTrue(all(item["pct"] is None for item in items))

    def test_code_fallback_has_no_live_claim(self):
        items = _local_board_catalog("半导体设备")
        self.assertEqual(items[0]["code"], "BK1326")
        self.assertIsNone(items[0]["pct"])

    def test_fuyao_catalog_miss_keeps_verified_alias_search_results(self):
        original = myagent_bridge._fuyao_board_catalog_cache
        myagent_bridge._fuyao_board_catalog_cache = (
            time.monotonic(), [{"code": "123456.TI", "name": "无关目录", "pct": None}],
        )
        try:
            result = asyncio.run(myagent_bridge.fund_flow_sectors("半导体设备材料", 20))
            self.assertEqual([item["code"] for item in result["items"]], ["BK1325", "BK1326"])
            self.assertEqual(result["source"], "扶摇目录 + 本地已核验别名")
            self.assertTrue(all(item["pct"] is None for item in result["items"]))
        finally:
            myagent_bridge._fuyao_board_catalog_cache = original


if __name__ == "__main__":
    unittest.main()
