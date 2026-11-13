package serviceauth

import (
	"strings"
	"testing"
	"time"
)

func TestPurposeCredentialCannotBeUpgradedOrRevealPAT(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	now := time.Unix(1800000000, 0)
	token, err := SealCredential(key, "runtime", "sk-blade-v3-private", now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(token, "private") {
		t.Fatal("underlying PAT exposed")
	}
	got, err := OpenCredential(key, token, now)
	if err != nil || got.Purpose != "runtime" || got.Token != "sk-blade-v3-private" {
		t.Fatalf("%+v %v", got, err)
	}
	if got.CanDecide() {
		t.Fatal("runtime acquired owner approval permission")
	}
	if _, err = OpenCredential(key, strings.Replace(token, "runtime", "backend", 1), now); err == nil {
		t.Fatal("purpose can be forged")
	}
	if _, err = OpenCredential(key, token, now.Add(2*time.Hour)); err == nil {
		t.Fatal("expired credential accepted")
	}
	backend, err := SealCredential(key, "backend", "sk-blade-v3-private", now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	got, err = OpenCredential(key, backend, now)
	if err != nil || !got.CanDecide() {
		t.Fatalf("backend rejected: %v", err)
	}
	if (PurposeCredential{Token: "sk-blade-v3-old-shared"}).CanDecide() {
		t.Fatal("old shared PAT can approve")
	}
}

func TestPythonPurposeCredentialWireParity(t *testing.T) {
	token := "ba-purpose-v1.runtime.qU9TT5DlephW9he0zUJzKBTWzLe_-IEYrfE35zl_gkXRzFNMSEliGA7aO-E2zyKL3UuHtrfwdpCY800tonbMTFOOBUiHZ9lIaosi_oWTZXy4j62mSThnnPp-OSOa6A"
	got, err := OpenCredential([]byte(strings.Repeat("k", 32)), token, time.Unix(1800000000, 0))
	if err != nil || got.Purpose != "runtime" || got.Token != "wire-test-pat" {
		t.Fatalf("Python wire format: %+v %v", got, err)
	}
}

func TestPythonOwnerCredentialWireParity(t *testing.T) {
	token := "ba-purpose-v1.owner.D2Bs7NtCq8b8uqGXSUYm_t59zRG3amRk_EoEoYWljWNMNnVhWpDzuFf39sGFhQ26QhfFbBzMcuA25VJxDdCJRMW1L0bxT5k5N3dRVswbOH3zPcBMGqgt_LXiLsKF"
	got, err := OpenCredential([]byte(strings.Repeat("k", 32)), token, time.Unix(1800000000, 0))
	if err != nil || got.Purpose != "owner" || got.Token != "wire-owner-pat" || !got.CanDecide() {
		t.Fatalf("Python owner credential: %+v %v", got, err)
	}
	if _, err = OpenCredential([]byte(strings.Repeat("k", 32)), strings.Replace(token, "owner", "runtime", 1), time.Unix(1800000000, 0)); err == nil {
		t.Fatal("owner purpose was forgeable")
	}
}
