#define _POSIX_C_SOURCE 200809L
#include <dirent.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef TARGET_UID
#define TARGET_UID 501
#endif

#ifndef TARGET_GID
#define TARGET_GID 20
#endif

static void walk_fd(int dir_fd) {
  DIR *dir = fdopendir(dir_fd);
  if (!dir) {
    close(dir_fd);
    return;
  }

  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL) {
    const char *name = ent->d_name;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
      continue;
    }

    struct stat st;
    if (fstatat(dir_fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
      continue;
    }

    int was_target_uid = (st.st_uid == TARGET_UID);
    if (!was_target_uid) {
      (void)fchownat(dir_fd, name, TARGET_UID, TARGET_GID, AT_SYMLINK_NOFOLLOW);
    }

    if (S_ISDIR(st.st_mode)) {
      /* Fast path: skip massive package stores already owned by dev (501). */
      if (was_target_uid &&
          (strcmp(name, "node_modules") == 0 || strcmp(name, ".pnpm-store") == 0)) {
        continue;
      }
      int sub_fd = openat(dir_fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (sub_fd >= 0) {
        walk_fd(sub_fd);
      }
    }
  }

  closedir(dir);
}

int main(void) {
  int root_fd = open("/workspaces", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (root_fd < 0) {
    return 0;
  }
  struct stat st;
  if (fstat(root_fd, &st) == 0 && st.st_uid != TARGET_UID) {
    (void)fchown(root_fd, TARGET_UID, TARGET_GID);
  }
  walk_fd(root_fd);
  return 0;
}
