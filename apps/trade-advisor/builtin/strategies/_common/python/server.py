"""Pure calculation bridge; no credentials, network or strategy orchestration."""
from typing import Any, Literal
from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel
from compute import analyze as calculate

mcp = FastMCP("strategy-compute")

class Analysis(BaseModel):
    code: str
    action: Literal["buy", "observe", "avoid"]
    reason: str
    features: dict[str, float]

@mcp.tool()
def analyze(bars: list[dict[str, Any]], parameters: dict[str, float]) -> Analysis:
    """Calculate the selected strategy from supplied raw daily bars. Missing data raises an error."""
    return Analysis.model_validate(calculate(bars, parameters))

class BatchAnalysis(BaseModel):
    results: list[Analysis]
    errors: dict[str, str]

@mcp.tool()
def analyze_many(bars_by_code: dict[str, list[dict[str, Any]]], parameters: dict[str, float]) -> BatchAnalysis:
    """Calculate multiple securities in one call; return per-code errors without discarding valid results."""
    if len(bars_by_code) > 500:
        raise ValueError("每批最多500只证券，请分批计算")
    results, errors = [], {}
    for code, bars in bars_by_code.items():
        try:
            if any(row.get("code") != code for row in bars):
                raise ValueError("日K证券身份与分组不符")
            result = Analysis.model_validate(calculate(bars, parameters))
            if result.code != code:
                raise ValueError("计算结果证券身份与分组不符")
            results.append(result)
        except (ValueError, TypeError, KeyError) as error:
            errors[code] = str(error)
    return BatchAnalysis(results=results, errors=errors)

if __name__ == "__main__":
    mcp.run(transport="stdio")
