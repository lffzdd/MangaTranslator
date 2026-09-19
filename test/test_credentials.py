from __future__ import annotations

import unittest

from server.credentials import (
    CredentialHandleUnknown,
    CredentialProviderMismatch,
    CredentialVault,
)


class CredentialVaultTests(unittest.TestCase):
    def setUp(self) -> None:
        self.vault = CredentialVault()

    def test_missing_handle_stays_unconfigured(self) -> None:
        self.assertIsNone(self.vault.resolve(None, "deepseek"))

    def test_provisioned_handle_resolves_for_its_provider(self) -> None:
        handle = self.vault.provision("deepseek", "sk-secret")
        credential = self.vault.resolve(handle, "deepseek")
        self.assertIsNotNone(credential)
        self.assertEqual(credential.secret, "sk-secret")

    def test_unknown_handle_is_distinguishable_from_a_provider_mismatch(self) -> None:
        # A key profile id is not a credential handle: the engine must say so
        # instead of reporting something that reads like an expiry.
        with self.assertRaises(CredentialHandleUnknown) as context:
            self.vault.resolve("deepseek-1732000000000", "deepseek")
        self.assertIn("activate_key_profile", str(context.exception))
        self.assertNotIn("'", str(context.exception))

    def test_provider_mismatch_names_both_providers(self) -> None:
        handle = self.vault.provision("deepseek", "sk-secret")
        with self.assertRaises(CredentialProviderMismatch) as context:
            self.vault.resolve(handle, "gemini")
        message = str(context.exception)
        self.assertIn("deepseek", message)
        self.assertIn("gemini", message)

    def test_openai_and_chatgpt_are_the_same_provider(self) -> None:
        handle = self.vault.provision("openai", "sk-secret")
        self.assertIsNotNone(self.vault.resolve(handle, "chatgpt"))
        self.assertIsNotNone(self.vault.resolve(handle, "openai"))

    def test_errors_keep_the_historic_exception_bases(self) -> None:
        with self.assertRaises(KeyError):
            self.vault.resolve("unknown", "deepseek")
        handle = self.vault.provision("deepseek", "sk-secret")
        with self.assertRaises(ValueError):
            self.vault.resolve(handle, "gemini")


if __name__ == "__main__":
    unittest.main()
