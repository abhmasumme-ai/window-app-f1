import base64
import copy
import hashlib
import json
import tempfile
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, patch

from cryptography.fernet import Fernet
from fastapi import HTTPException

import relay_server
from auth_store import (
    AuthStore,
    DEFAULT_LANDING_CONTENT,
    SERVICE_PLAN_PRICES_USD,
    _LEGACY_DEFAULT_LANDING_TUTORIALS,
    _LEGACY_DEFAULT_TUTORIAL_DESCRIPTION,
)


PNG_DATA = b"\x89PNG\r\n\x1a\nvalid-test-image"


class FakeRequest:
    def __init__(self, body, authorization=""):
        self.body = body
        self.headers = {"content-length": str(len(json.dumps(body).encode()))}
        self.authorization = authorization

    async def stream(self):
        yield json.dumps(self.body).encode()

    async def json(self):
        return self.body


class FakePlanStore:
    def __init__(self):
        self.create_plan_order = AsyncMock(return_value={
            "id": 31,
            "key_count": 1,
            "duration_months": 3,
            "categories": ["delivery"],
            "amount_usd": 300,
            "payment_method": "binance",
            "payment_reference": "TX-31",
            "status": "pending",
        })
        self.get_payment_settings = AsyncMock(return_value={
            "binance_instructions": "Pay using Binance Pay",
            "binance_qr_data_url": "",
            "card_url": "https://pay.example.test",
            "card_instructions": "Pay by card",
        })
        landing_content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        landing_content["payment_methods"][0]["enabled"] = True
        landing_content["payment_methods"][1]["enabled"] = True
        landing_content["payment_methods"][0]["instructions"] = "Pay using Binance Pay"
        landing_content["payment_methods"][1]["instructions"] = "Pay by card"
        self.get_landing_content = AsyncMock(return_value=landing_content)
        self.set_landing_content = AsyncMock()
        self.set_payment_settings = AsyncMock()
        self.list_plan_orders = AsyncMock(return_value=[])
        self.get_plan_order_proof = AsyncMock(return_value=None)
        self.has_active_service_key = AsyncMock(return_value=False)
        self.authenticate = AsyncMock(return_value=None)
        self.create_project_admin_download_token = AsyncMock(return_value={
            "download_token": "admin-download-token",
            "expires_at": "2026-12-13T13:25:00+00:00",
            "username": "owner",
        })
        self.consume_project_admin_download_token = AsyncMock(return_value=True)
        self.review_plan_order = AsyncMock(return_value={
            "id": 31,
            "user_id": 7,
            "status": "approved",
            "key_count": 1,
        })
        self.validate_service_key = AsyncMock(return_value=False)
        self.ensure_project_admin_service_keys = AsyncMock(return_value=[
            {
                "category": "delivery",
                "service_key": "sx_owner_delivery",
                "expires_at": None,
            },
        ])

    async def find_session(self, token):
        if token not in {
            "member-token",
            "other-member-token",
            "project-token",
            "project-web-token",
        }:
            return None
        return {
            "id": "session",
            "user_id": 8 if token == "other-member-token" else 7,
            "role": (
                "project_admin"
                if token in {"project-token", "project-web-token"}
                else "user"
            ),
            "client_type": (
                "project_admin"
                if token == "project-web-token"
                else "desktop" if token == "project-token" else "landing"
            ),
            "username": "member",
            "email": "member@example.test",
        }


class FakeKeyConnection:
    def __init__(self):
        self.calls = []

    async def fetchrow(self, _query, *_args):
        return {
            "id": 31,
            "user_id": 7,
            "key_count": 2,
            "duration_months": 3,
            "categories": ["delivery", "wicket"],
            "status": "pending",
        }

    async def execute(self, query, *args):
        self.calls.append((query, args))

    @asynccontextmanager
    async def transaction(self):
        yield


class FakeKeyPool:
    def __init__(self):
        self.connection = FakeKeyConnection()

    @asynccontextmanager
    async def acquire(self):
        yield self.connection


class FakeOwnerServiceKeyPool:
    def __init__(self):
        self.records = []
        self.insert_count = 0

    @asynccontextmanager
    async def acquire(self):
        yield self

    @asynccontextmanager
    async def transaction(self):
        yield

    async def fetchrow(self, query, *args):
        if "SELECT id FROM app_users" in query:
            return {"id": args[0]}
        raise AssertionError("unexpected owner service-key row query")

    async def execute(self, query, *args):
        if "INSERT INTO app_service_keys" in query:
            self.insert_count += 1
            self.records.append({
                "user_id": args[0],
                "category": args[1],
                "key_hash": args[2],
                "encrypted_secret": args[3],
                "expires_at": None,
                "revoked_at": None,
            })
            return "INSERT 0 1"
        raise AssertionError("unexpected owner service-key update")

    async def fetch(self, query, user_id):
        if "order_id IS NULL" not in query or user_id != 7:
            raise AssertionError("unexpected owner service-key lookup")
        return [
            row for row in self.records
            if row["user_id"] == user_id
            and row["revoked_at"] is None
            and row["expires_at"] is None
        ]


class FakeOrderInsertPool:
    def __init__(self, content=None):
        self.args = None
        self.content = copy.deepcopy(content or DEFAULT_LANDING_CONTENT)
        self.content["payment_methods"][0]["enabled"] = True
        self.content["payment_methods"][1]["enabled"] = True
        self.content["payment_methods"][0]["instructions"] = "Binance payment instructions"
        self.content["payment_methods"][1]["instructions"] = "Card payment instructions"

    async def fetch(self, _query, *_args):
        return [{
            "setting_key": "landing_page_content",
            "setting_value": json.dumps(self.content),
        }]

    async def fetchrow(self, _query, *args):
        self.args = args
        return {
            "id": 31,
            "key_count": args[1],
            "duration_months": args[2],
            "categories": args[3],
            "amount_usd": args[4],
            "payment_method": args[5],
            "payment_reference": args[6],
            "status": "pending",
        }


class PlanSalesApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = FakePlanStore()
        self.store_patch = patch.object(relay_server, "AUTH_STORE", self.store)
        self.store_patch.start()
        self.addCleanup(self.store_patch.stop)

    async def test_public_plan_catalog_matches_fixed_prices(self):
        result = await relay_server.api_service_plans()

        self.assertEqual(result["months"], [1, 3, 6, 12])
        self.assertEqual(result["prices_usd"]["1"]["3"], 300)
        self.assertEqual(result["prices_usd"]["3"]["12"], 2800)

    async def test_download_info_requires_an_active_key_and_account_session(self):
        self.store.has_active_service_key.return_value = False
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            result = await relay_server.app_download_info("Bearer member-token")

        body = json.loads(result.body)
        self.assertFalse(body["available"])
        self.assertFalse(body["has_active_service_key"])
        self.assertTrue(body["installer_available"])
        self.store.has_active_service_key.assert_awaited_once_with(7)
        self.assertEqual(result.headers["cache-control"], "no-store")

        with self.assertRaises(HTTPException) as raised:
            await relay_server.app_download_info(None)
        self.assertEqual(raised.exception.status_code, 401)

    async def test_project_admin_session_cannot_bypass_download_token_flow(self):
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            with self.assertRaises(HTTPException) as info_error:
                await relay_server.app_download_info("Bearer project-token")
            with self.assertRaises(HTTPException) as download_error:
                await relay_server.app_download("Bearer project-token")

        self.assertEqual(info_error.exception.status_code, 403)
        self.assertEqual(download_error.exception.status_code, 403)
        self.store.has_active_service_key.assert_not_awaited()

    async def test_project_admin_can_retrieve_permanent_owner_service_keys(self):
        result = await relay_server.api_admin_owner_service_keys(
            "Bearer project-token"
        )

        body = json.loads(result.body)
        self.assertEqual(body["keys"][0]["category"], "delivery")
        self.assertEqual(result.headers["cache-control"], "no-store")
        self.store.ensure_project_admin_service_keys.assert_awaited_once_with(7)
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_owner_service_keys("Bearer member-token")
        self.assertEqual(raised.exception.status_code, 403)

    async def test_landing_login_detects_project_admin_and_issues_download_only_token(self):
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            result = await relay_server.api_auth_landing_login(
                FakeRequest({
                    "identifier": "owner",
                    "password": "valid-password",
                })
            )

        body = json.loads(result.body)
        self.assertEqual(body["download_token"], "admin-download-token")
        self.assertEqual(body["login_type"], "project_admin_download")
        self.assertEqual(body["user"]["username"], "owner")
        self.assertNotIn("access_token", body)
        self.assertEqual(result.headers["cache-control"], "no-store")
        self.store.create_project_admin_download_token.assert_awaited_once_with(
            "owner", "valid-password"
        )

    async def test_short_lived_admin_download_token_downloads_once(self):
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            result = await relay_server.app_download(
                "Bearer admin-download-token"
            )

        self.assertEqual(Path(result.path), Path(__file__))
        self.assertEqual(result.headers["cache-control"], "no-store")
        self.store.consume_project_admin_download_token.assert_awaited_once_with(
            "admin-download-token"
        )

    async def test_download_requires_an_active_service_key(self):
        self.store.has_active_service_key.return_value = False
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            with self.assertRaises(HTTPException) as raised:
                await relay_server.app_download("Bearer member-token")

        self.assertEqual(raised.exception.status_code, 403)
        self.store.has_active_service_key.assert_awaited_once_with(7)

    async def test_account_with_active_key_can_download_installer(self):
        self.store.has_active_service_key.return_value = True
        with patch.object(relay_server, "APP_INSTALLER_FILE", Path(__file__)):
            result = await relay_server.app_download("Bearer member-token")

        self.assertEqual(Path(result.path), Path(__file__))
        self.assertEqual(
            result.media_type,
            "application/vnd.microsoft.portable-executable",
        )

    async def test_plan_order_uses_authenticated_user_and_image_proof(self):
        screenshot = "data:image/png;base64," + base64.b64encode(PNG_DATA).decode()
        result = await relay_server.api_account_create_plan_order(
            FakeRequest({
                "key_count": 1,
                "duration_months": 3,
                "categories": ["delivery"],
                "payment_method": "binance",
                "payment_reference": " TX-31 ",
                "payment_proof": screenshot,
            }),
            "Bearer member-token",
        )

        self.assertEqual(result.status_code, 201)
        self.store.create_plan_order.assert_awaited_once_with(
            7, 1, 3, ["delivery"], "binance", "TX-31", PNG_DATA, "image/png"
        )

    async def test_plan_order_rejects_mismatched_category_count(self):
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_account_create_plan_order(
                FakeRequest({
                    "key_count": 2,
                    "duration_months": 3,
                    "categories": ["delivery"],
                    "payment_method": "binance",
                    "payment_reference": "TX-31",
                    "payment_proof": "data:image/png;base64,"
                    + base64.b64encode(PNG_DATA).decode(),
                }),
                "Bearer member-token",
            )

        self.assertEqual(raised.exception.status_code, 400)
        self.store.create_plan_order.assert_not_awaited()

    async def test_plan_order_requires_configured_payment_details(self):
        content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        content["payment_methods"][0]["instructions"] = ""
        content["payment_methods"][0]["qr_url"] = ""
        self.store.get_landing_content.return_value = content
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_account_create_plan_order(
                FakeRequest({
                    "key_count": 1,
                    "duration_months": 1,
                    "categories": ["delivery"],
                    "payment_method": "binance",
                    "payment_reference": "TX-31",
                    "payment_proof": "data:image/png;base64,"
                    + base64.b64encode(PNG_DATA).decode(),
                }),
                "Bearer member-token",
            )

        self.assertEqual(raised.exception.status_code, 400)
        self.store.create_plan_order.assert_not_awaited()

    async def test_custom_enabled_payment_method_can_create_order(self):
        content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        content["payment_methods"] = [{
            "id": "bank-transfer",
            "label": "Bank transfer",
            "enabled": True,
            "instructions": "Send payment to the configured account.",
            "payment_url": "",
            "qr_url": "",
        }]
        self.store.get_landing_content.return_value = content
        screenshot = "data:image/png;base64," + base64.b64encode(PNG_DATA).decode()

        result = await relay_server.api_account_create_plan_order(
            FakeRequest({
                "key_count": 1,
                "duration_months": 1,
                "categories": ["delivery"],
                "payment_method": "bank-transfer",
                "payment_reference": "BANK-31",
                "payment_proof": screenshot,
            }),
            "Bearer member-token",
        )

        self.assertEqual(result.status_code, 201)
        self.store.create_plan_order.assert_awaited_once_with(
            7, 1, 1, ["delivery"], "bank-transfer", "BANK-31", PNG_DATA, "image/png"
        )

    async def test_landing_content_can_only_be_changed_by_project_admin(self):
        body = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        result = await relay_server.api_admin_set_landing_content(
            FakeRequest(body), "Bearer project-token"
        )

        self.assertEqual(result.status_code, 200)
        self.store.set_landing_content.assert_awaited_once_with(body)
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_landing_content(
                FakeRequest(body), "Bearer member-token"
            )
        self.assertEqual(raised.exception.status_code, 403)

    async def test_landing_policy_text_is_saved_and_required(self):
        body = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        body["terms_of_use_text"] = "Updated terms for testing."

        result = await relay_server.api_admin_set_landing_content(
            FakeRequest(body), "Bearer project-token"
        )

        self.assertEqual(result.status_code, 200)
        saved = self.store.set_landing_content.await_args.args[0]
        self.assertEqual(saved["terms_of_use_text"], "Updated terms for testing.")

        body["privacy_policy_text"] = ""
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_landing_content(
                FakeRequest(body), "Bearer project-token"
            )
        self.assertEqual(raised.exception.status_code, 400)

    async def test_landing_content_rejects_non_https_payment_links(self):
        body = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        body["payment_methods"][0]["payment_url"] = "http://pay.example.test"
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_landing_content(
                FakeRequest(body), "Bearer project-token"
            )
        self.assertEqual(raised.exception.status_code, 400)
        self.store.set_landing_content.assert_not_awaited()

    async def test_landing_content_accepts_custom_contact_methods(self):
        body = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        body["contacts"].append({
            "id": "support-phone",
            "label": "Phone support",
            "url": "tel:+15551234567",
        })

        result = await relay_server.api_admin_set_landing_content(
            FakeRequest(body), "Bearer project-token"
        )

        self.assertEqual(result.status_code, 200)
        saved = self.store.set_landing_content.await_args.args[0]
        self.assertEqual(saved["contacts"][-1]["label"], "Phone support")

    async def test_landing_content_rejects_unsafe_contact_links(self):
        body = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        body["contacts"][0]["url"] = "javascript:alert(1)"

        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_landing_content(
                FakeRequest(body), "Bearer project-token"
            )

        self.assertEqual(raised.exception.status_code, 400)
        self.store.set_landing_content.assert_not_awaited()

    async def test_landing_media_upload_validates_type_and_stores_generated_name(self):
        class UploadRequest:
            headers = {
                "content-length": str(len(PNG_DATA)),
                "content-type": "image/png",
            }

            async def stream(self):
                yield PNG_DATA

        with tempfile.TemporaryDirectory() as media_dir:
            with patch.object(relay_server, "LANDING_MEDIA_DIR", Path(media_dir)):
                result = await relay_server.api_admin_upload_landing_media(
                    UploadRequest(), "image", "Bearer project-token"
                )
                self.assertEqual(result["status"], "ok")
                filename = result["url"].rsplit("/", 1)[-1]
                self.assertRegex(filename, r"^[a-f0-9]{32}\.png$")
                self.assertEqual((Path(media_dir) / filename).read_bytes(), PNG_DATA)

    async def test_public_plan_catalog_uses_admin_configured_prices(self):
        content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        content["prices_usd"]["1"]["3"] = 345
        self.store.get_landing_content.return_value = content

        result = await relay_server.api_service_plans()

        self.assertEqual(result["prices_usd"]["1"]["3"], 345)

    async def test_only_project_admin_can_review_a_plan_order(self):
        await relay_server.api_admin_review_plan_order(
            31, FakeRequest({"approve": True}), "Bearer project-token"
        )
        self.store.review_plan_order.assert_awaited_once_with(
            31, 7, approve=True
        )

        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_review_plan_order(
                31, FakeRequest({"approve": True}), "Bearer member-token"
            )
        self.assertEqual(raised.exception.status_code, 403)

    async def test_only_project_admin_can_configure_payment_details(self):
        body = {
            "binance_instructions": "Pay by Binance Pay",
            "binance_qr_data_url": "",
            "card_url": "https://pay.example.test/checkout",
            "card_instructions": "Pay by card",
        }
        result = await relay_server.api_admin_set_payment_settings(
            FakeRequest(body), "Bearer project-token"
        )

        self.assertEqual(result["status"], "ok")
        self.store.set_payment_settings.assert_awaited_once_with(body)
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_payment_settings(
                FakeRequest(body), "Bearer member-token"
            )
        self.assertEqual(raised.exception.status_code, 403)

    async def test_card_payment_link_must_use_https(self):
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_admin_set_payment_settings(
                FakeRequest({
                    "binance_instructions": "",
                    "binance_qr_data_url": "",
                    "card_url": "http://pay.example.test",
                    "card_instructions": "",
                }),
                "Bearer project-token",
            )

        self.assertEqual(raised.exception.status_code, 400)
        self.store.set_payment_settings.assert_not_awaited()

    async def test_purchased_key_is_rejected_for_a_different_account(self):
        self.store.validate_service_key.return_value = False
        with patch.object(relay_server, "check_service_key", return_value=False):
            with self.assertRaises(HTTPException) as raised:
                await relay_server.api_validate_service_key(
                    FakeRequest({
                        "category": "delivery",
                        "service_key": "sx_example",
                    }),
                    "Bearer other-member-token",
                )

        self.assertEqual(raised.exception.status_code, 403)
        self.store.validate_service_key.assert_awaited_once_with(
            8, "delivery", "sx_example"
        )

    async def test_project_admin_desktop_can_validate_its_owner_key(self):
        self.store.validate_service_key.return_value = True
        with patch.object(relay_server, "check_service_key", return_value=False):
            result = await relay_server.api_validate_service_key(
                FakeRequest({
                    "category": "delivery",
                    "service_key": "sx_owner_delivery",
                }),
                "Bearer project-token",
            )

        self.assertEqual(result, {"status": "ok", "valid": True})
        self.store.validate_service_key.assert_awaited_once_with(
            7, "delivery", "sx_owner_delivery"
        )

    async def test_project_admin_web_session_cannot_validate_owner_keys(self):
        with self.assertRaises(HTTPException) as raised:
            await relay_server.api_validate_service_key(
                FakeRequest({
                    "category": "delivery",
                    "service_key": "sx_owner_delivery",
                }),
                "Bearer project-web-token",
            )

        self.assertEqual(raised.exception.status_code, 403)
        self.store.validate_service_key.assert_not_awaited()


class PlanSalesStoreTests(unittest.IsolatedAsyncioTestCase):
    async def test_company_logo_mark_is_served_as_svg(self):
        response = await relay_server.company_logo_mark()

        self.assertEqual(response.media_type, "image/svg+xml")
        self.assertEqual(response.path, relay_server.COMPANY_LOGO_MARK)

    async def test_stored_legacy_contacts_are_migrated_to_editable_methods(self):
        legacy_content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        legacy_content["contacts"] = {
            "telegram_url": "https://t.me/support",
            "live_chat_url": "",
            "email": "help@example.test",
        }
        legacy_content["footer_text"] = "Spider X · Cricket Automation"
        for field in (
            "footer_description",
            "risk_notice",
            "terms_of_use_text",
            "privacy_policy_text",
            "refund_policy_text",
        ):
            legacy_content.pop(field)

        class Pool:
            async def fetch(self, _query):
                return [{
                    "setting_key": "landing_page_content",
                    "setting_value": json.dumps(legacy_content),
                }]

        content = await AuthStore(Pool()).get_landing_content()

        self.assertEqual(content["contacts"][0]["url"], "https://t.me/support")
        self.assertEqual(content["contacts"][2]["url"], "mailto:help@example.test")
        self.assertEqual(content["footer_text"], "© 2026 Spider X. All rights reserved.")
        self.assertIn("automated AI tool", content["terms_of_use_text"])
        self.assertIn("payment proof", content["refund_policy_text"])

    async def test_legacy_default_tutorials_migrate_to_walkthrough_content(self):
        stored_content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        stored_content["tutorial_description"] = _LEGACY_DEFAULT_TUTORIAL_DESCRIPTION
        stored_content["tutorials"] = copy.deepcopy(
            _LEGACY_DEFAULT_LANDING_TUTORIALS
        )
        stored_content["demo_video_url"] = ""
        stored_content["hero_title"] = "Custom landing headline"

        class Pool:
            saved_value = None

            async def fetch(self, _query):
                return [{
                    "setting_key": "landing_page_content",
                    "setting_value": json.dumps(stored_content),
                }]

            async def execute(self, _query, value, _setting_key):
                self.saved_value = value

        pool = Pool()
        content = await AuthStore(pool).get_landing_content()

        self.assertEqual(
            content["demo_video_url"],
            "/landing-media/d8db5a5b4451d9a8b45ecadac6c6db81.mp4",
        )
        self.assertEqual(content["hero_title"], "Custom landing headline")
        self.assertEqual(content["tutorials"], DEFAULT_LANDING_CONTENT["tutorials"])
        self.assertIsNotNone(pool.saved_value)
        self.assertEqual(
            json.loads(pool.saved_value)["demo_video_url"],
            DEFAULT_LANDING_CONTENT["demo_video_url"],
        )

    async def test_custom_tutorials_are_not_overwritten_by_default_migration(self):
        stored_content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        stored_content["tutorial_description"] = _LEGACY_DEFAULT_TUTORIAL_DESCRIPTION
        stored_content["tutorials"] = copy.deepcopy(
            _LEGACY_DEFAULT_LANDING_TUTORIALS
        )
        stored_content["tutorials"][0]["title"] = "My custom install guide"
        stored_content["demo_video_url"] = ""

        class Pool:
            async def fetch(self, _query):
                return [{
                    "setting_key": "landing_page_content",
                    "setting_value": json.dumps(stored_content),
                }]

        content = await AuthStore(Pool()).get_landing_content()

        self.assertEqual(content["tutorials"][0]["title"], "My custom install guide")
        self.assertEqual(content["demo_video_url"], "")

    async def test_legacy_payment_settings_enable_only_configured_methods(self):
        class Pool:
            async def fetch(self, _query):
                return [
                    {"setting_key": "payment_binance_instructions", "setting_value": "Pay by Binance"},
                    {"setting_key": "payment_card_instructions", "setting_value": ""},
                    {"setting_key": "payment_card_url", "setting_value": ""},
                    {"setting_key": "payment_binance_qr_data_url", "setting_value": ""},
                ]

        content = await AuthStore(Pool()).get_landing_content()

        self.assertTrue(content["payment_methods"][0]["enabled"])
        self.assertFalse(content["payment_methods"][1]["enabled"])

    async def test_fixed_matrix_values_are_not_derived_from_monthly_price(self):
        self.assertEqual(SERVICE_PLAN_PRICES_USD[1][3], 300)
        self.assertEqual(SERVICE_PLAN_PRICES_USD[2][6], 1300)
        self.assertEqual(SERVICE_PLAN_PRICES_USD[3][12], 2800)

    async def test_active_key_check_is_limited_to_unrevoked_unexpired_keys(self):
        class Pool:
            async def fetchval(self, query, user_id):
                self.query = query
                self.user_id = user_id
                return True

        pool = Pool()
        store = AuthStore(pool)

        self.assertTrue(await store.has_active_service_key(17))
        self.assertEqual(pool.user_id, 17)
        self.assertIn("revoked_at IS NULL", pool.query)
        self.assertIn("expires_at IS NULL OR expires_at > now()", pool.query)

    async def test_project_admin_owner_keys_are_permanent_and_reused(self):
        pool = FakeOwnerServiceKeyPool()
        store = AuthStore(pool)
        store.service_key_cipher = Fernet(Fernet.generate_key())

        first = await store.ensure_project_admin_service_keys(7)
        second = await store.ensure_project_admin_service_keys(7)

        self.assertEqual(
            [key["category"] for key in first],
            ["delivery", "wicket", "batsman"],
        )
        self.assertTrue(all(key["expires_at"] is None for key in first))
        self.assertEqual(
            [key["service_key"] for key in first],
            [key["service_key"] for key in second],
        )
        self.assertEqual(pool.insert_count, 3)

    async def test_project_admin_owner_keys_require_encryption_configuration(self):
        store = AuthStore(FakeOwnerServiceKeyPool())

        with self.assertRaisesRegex(RuntimeError, "SERVICE_KEY_ENCRYPTION_KEY"):
            await store.ensure_project_admin_service_keys(7)

    async def test_approval_creates_encrypted_category_specific_keys(self):
        pool = FakeKeyPool()
        store = AuthStore(pool)
        store.service_key_cipher = Fernet(Fernet.generate_key())

        result = await store.review_plan_order(31, 99, approve=True)

        inserts = [
            args for query, args in pool.connection.calls
            if "INSERT INTO app_service_keys" in query
        ]
        self.assertEqual(result["status"], "approved")
        self.assertEqual(len(inserts), 2)
        self.assertEqual([args[2] for args in inserts], ["delivery", "wicket"])
        for args in inserts:
            secret = store.service_key_cipher.decrypt(args[4]).decode()
            self.assertTrue(secret.startswith("sx_"))
            self.assertEqual(args[3], hashlib.sha256(secret.encode()).hexdigest())
            self.assertEqual(args[5], 3)

    async def test_plan_order_amount_is_calculated_by_the_server(self):
        content = copy.deepcopy(DEFAULT_LANDING_CONTENT)
        content["prices_usd"]["2"]["6"] = 1475
        pool = FakeOrderInsertPool(content)
        store = AuthStore(pool)

        order = await store.create_plan_order(
            7, 2, 6, ["delivery", "wicket"], "card", "CARD-6",
            PNG_DATA, "image/png",
        )

        self.assertEqual(order["amount_usd"], 1475)
        self.assertEqual(pool.args[4], 1475)

    async def test_approval_fails_without_a_persistent_encryption_key(self):
        pool = FakeKeyPool()
        store = AuthStore(pool)

        with self.assertRaisesRegex(RuntimeError, "SERVICE_KEY_ENCRYPTION_KEY"):
            await store.review_plan_order(31, 99, approve=True)

        self.assertEqual(pool.connection.calls, [])
