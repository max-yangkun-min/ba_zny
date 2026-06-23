#!/usr/bin/env python
"""MCP stdio server for mortgage calculations."""

from __future__ import annotations

from typing import Any

from mcp.server.fastmcp import FastMCP


mcp = FastMCP("mortgage_calculator")


def _round_money(value: float) -> float:
    return round(value + 1e-9, 2)


def _months(years: int | None = None, months: int | None = None) -> int:
    if months is not None:
        total = int(months)
    elif years is not None:
        total = int(years) * 12
    else:
        raise ValueError("years or months is required")
    if total <= 0:
        raise ValueError("loan term must be positive")
    return total


def _monthly_rate(annual_rate: float) -> float:
    if annual_rate < 0:
        raise ValueError("annual_rate must be non-negative")
    return annual_rate / 100 / 12


def _schedule_equal_payment(principal: float, annual_rate: float, total_months: int) -> dict[str, Any]:
    if principal <= 0:
        raise ValueError("principal must be positive")
    rate = _monthly_rate(annual_rate)
    if rate == 0:
        monthly_payment = principal / total_months
    else:
        factor = (1 + rate) ** total_months
        monthly_payment = principal * rate * factor / (factor - 1)

    balance = principal
    schedule: list[dict[str, Any]] = []
    for period in range(1, total_months + 1):
        interest = balance * rate
        principal_paid = monthly_payment - interest
        if period == total_months:
            principal_paid = balance
            monthly_payment = principal_paid + interest
        balance = max(0.0, balance - principal_paid)
        schedule.append(
            {
                "period": period,
                "payment": _round_money(monthly_payment),
                "principal": _round_money(principal_paid),
                "interest": _round_money(interest),
                "remaining_principal": _round_money(balance),
            }
        )

    total_payment = sum(item["payment"] for item in schedule)
    return {
        "repayment_method": "equal_payment",
        "monthly_payment": schedule[0]["payment"],
        "total_payment": _round_money(total_payment),
        "total_interest": _round_money(total_payment - principal),
        "schedule": schedule,
    }


def _schedule_equal_principal(principal: float, annual_rate: float, total_months: int) -> dict[str, Any]:
    if principal <= 0:
        raise ValueError("principal must be positive")
    rate = _monthly_rate(annual_rate)
    monthly_principal = principal / total_months
    balance = principal
    schedule: list[dict[str, Any]] = []
    for period in range(1, total_months + 1):
        interest = balance * rate
        principal_paid = balance if period == total_months else monthly_principal
        payment = principal_paid + interest
        balance = max(0.0, balance - principal_paid)
        schedule.append(
            {
                "period": period,
                "payment": _round_money(payment),
                "principal": _round_money(principal_paid),
                "interest": _round_money(interest),
                "remaining_principal": _round_money(balance),
            }
        )

    total_payment = sum(item["payment"] for item in schedule)
    return {
        "repayment_method": "equal_principal",
        "first_month_payment": schedule[0]["payment"],
        "last_month_payment": schedule[-1]["payment"],
        "monthly_principal": _round_money(monthly_principal),
        "total_payment": _round_money(total_payment),
        "total_interest": _round_money(total_payment - principal),
        "schedule": schedule,
    }


def _compact_schedule(payload: dict[str, Any], include_schedule: bool) -> dict[str, Any]:
    if include_schedule:
        return payload
    schedule = payload.pop("schedule", [])
    if len(schedule) <= 6:
        payload["schedule_preview"] = schedule
    else:
        payload["schedule_preview"] = {
            "first_periods": schedule[:3],
            "last_periods": schedule[-3:],
            "omitted_periods": len(schedule) - 6,
        }
    return payload


def _calculate_mortgage_payload(
    principal: float,
    annual_rate: float,
    repayment_method: str,
    *,
    years: int | None = None,
    months: int | None = None,
    include_schedule: bool = False,
) -> dict[str, Any]:
    total_months = _months(years=years, months=months)
    method = repayment_method.strip().lower()
    if method in {"equal_payment", "等额本息"}:
        result = _schedule_equal_payment(principal, annual_rate, total_months)
    elif method in {"equal_principal", "等额本金"}:
        result = _schedule_equal_principal(principal, annual_rate, total_months)
    else:
        raise ValueError("repayment_method must be equal_payment or equal_principal")
    result.update(
        {
            "principal": _round_money(principal),
            "annual_rate": annual_rate,
            "months": total_months,
        }
    )
    return _compact_schedule(result, include_schedule)


def _summary(payload: dict[str, Any]) -> dict[str, Any]:
    keys = [
        "repayment_method",
        "monthly_payment",
        "first_month_payment",
        "last_month_payment",
        "monthly_principal",
        "total_payment",
        "total_interest",
    ]
    return {key: payload[key] for key in keys if key in payload}


@mcp.tool()
def calculate_mortgage(
    principal: float,
    annual_rate: float,
    repayment_method: str,
    years: int | None = None,
    months: int | None = None,
    include_schedule: bool = False,
) -> dict[str, Any]:
    """Calculate one mortgage plan."""
    return _calculate_mortgage_payload(
        principal,
        annual_rate,
        repayment_method,
        years=years,
        months=months,
        include_schedule=include_schedule,
    )


@mcp.tool()
def compare_repayment_methods(
    principal: float,
    annual_rate: float,
    years: int | None = None,
    months: int | None = None,
) -> dict[str, Any]:
    """Compare equal payment and equal principal repayment methods."""
    total_months = _months(years=years, months=months)
    equal_payment = _calculate_mortgage_payload(
        principal,
        annual_rate,
        "equal_payment",
        months=total_months,
    )
    equal_principal = _calculate_mortgage_payload(
        principal,
        annual_rate,
        "equal_principal",
        months=total_months,
    )
    return {
        "principal": _round_money(principal),
        "annual_rate": annual_rate,
        "months": total_months,
        "equal_payment": _summary(equal_payment),
        "equal_principal": _summary(equal_principal),
        "interest_saved_by_equal_principal": _round_money(
            equal_payment["total_interest"] - equal_principal["total_interest"]
        ),
    }


@mcp.tool()
def calculate_combined_loan(
    commercial_principal: float,
    commercial_annual_rate: float,
    fund_principal: float,
    fund_annual_rate: float,
    repayment_method: str,
    years: int | None = None,
    months: int | None = None,
    include_schedule: bool = False,
) -> dict[str, Any]:
    """Calculate a combined commercial and housing fund mortgage."""
    total_months = _months(years=years, months=months)
    commercial = _calculate_mortgage_payload(
        commercial_principal,
        commercial_annual_rate,
        repayment_method,
        months=total_months,
        include_schedule=True,
    )
    fund = _calculate_mortgage_payload(
        fund_principal,
        fund_annual_rate,
        repayment_method,
        months=total_months,
        include_schedule=True,
    )
    combined_schedule = []
    for left, right in zip(commercial["schedule"], fund["schedule"], strict=True):
        combined_schedule.append(
            {
                "period": left["period"],
                "payment": _round_money(left["payment"] + right["payment"]),
                "principal": _round_money(left["principal"] + right["principal"]),
                "interest": _round_money(left["interest"] + right["interest"]),
                "remaining_principal": _round_money(
                    left["remaining_principal"] + right["remaining_principal"]
                ),
            }
        )
    return _compact_schedule(
        {
            "repayment_method": commercial["repayment_method"],
            "months": total_months,
            "commercial_loan": _summary(commercial),
            "fund_loan": _summary(fund),
            "total_principal": _round_money(commercial_principal + fund_principal),
            "total_payment": _round_money(
                commercial["total_payment"] + fund["total_payment"]
            ),
            "total_interest": _round_money(
                commercial["total_interest"] + fund["total_interest"]
            ),
            "schedule": combined_schedule,
        },
        include_schedule,
    )


if __name__ == "__main__":
    mcp.run()
