from app.modules import market


def test_core_index_snapshot_labels_000688_as_star_50(monkeypatch):
    class Response:
        text = (
            'v_sh000001="上证指数~1~2~3~4~5~6~7~8~9~10~11~12~13~14~15~16~17~18~19~20~21~22~23~24~25~26~27~28~29~30~31~0.1";'
            'v_sz399001="深证成指~1~2~2~4~5~6~7~8~9~10~11~12~13~14~15~16~17~18~19~20~21~22~23~24~25~26~27~28~29~30~31~0.2";'
            'v_sz399006="创业板指~1~2~2~4~5~6~7~8~9~10~11~12~13~14~15~16~17~18~19~20~21~22~23~24~25~26~27~28~29~30~31~0.3";'
            'v_sh000688="科创50~1~2~2~4~5~6~7~8~9~10~11~12~13~14~15~16~17~18~19~20~21~22~23~24~25~26~27~28~29~30~31~0.4";'
        ),
        encoding = 'gbk'

        def raise_for_status(self):
            return None

    monkeypatch.setattr(market.httpx, 'get', lambda *args, **kwargs: Response())
    rows = market.index_snapshot()['items']
    assert rows[-1]['symbol'] == '000688'
    assert rows[-1]['name'] == '科创50'
