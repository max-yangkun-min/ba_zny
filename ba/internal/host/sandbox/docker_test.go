package sandbox

import "testing"

func TestContainerIDFromMountinfo(t *testing.T) {
	id := "06f7c089e62186912823d6463ec5711884e351be6a15283a5bd8e5bef90d05e6"
	mountinfo := "1 0 0:1 / / rw - overlay overlay rw\n" +
		"2 1 8:1 /var/lib/docker/containers/" + id + "/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n"
	if got := containerIDFromMountinfo(mountinfo); got != id {
		t.Fatalf("got %q", got)
	}
	if got := containerIDFromMountinfo("1 0 0:1 /containers/short/x / rw\n"); got != "" {
		t.Fatalf("expected empty, got %q", got)
	}
}
