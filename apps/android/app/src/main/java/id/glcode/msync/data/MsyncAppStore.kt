package id.glcode.msync.data

import android.content.Context
import id.glcode.msync.core.DEFAULT_PROFILE_ID
import id.glcode.msync.core.PluginEngine
import id.glcode.msync.core.ProfileConfig
import id.glcode.msync.core.ProfileDataSnapshot
import id.glcode.msync.core.ProfileRegistry
import java.util.UUID

/**
 * Profile-isolated local persistence backed by private app SharedPreferences.
 * Always cold-starts on [DEFAULT_PROFILE_ID] so hidden/private vaults never leak after restart.
 */
class MsyncAppStore(context: Context) {

    private val prefs = context.getSharedPreferences("msync_v1_store", Context.MODE_PRIVATE)

    fun getOrCreateDeviceId(): String {
        val existing = prefs.getString(KEY_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val created = "and-${UUID.randomUUID().toString().replace("-", "").take(12)}"
        prefs.edit().putString(KEY_DEVICE_ID, created).apply()
        return created
    }

    fun loadRegistry(): ProfileRegistry {
        val raw = prefs.getString(KEY_REGISTRY, null)
        if (raw.isNullOrBlank()) return ProfileRegistry()
        val parsed = runCatching {
            PluginEngine.json.decodeFromString<ProfileRegistry>(raw)
        }.getOrDefault(ProfileRegistry())
        return if (parsed.profiles.any { it.profileId == DEFAULT_PROFILE_ID }) {
            parsed
        } else {
            parsed.copy(
                profiles = listOf(ProfileConfig(DEFAULT_PROFILE_ID, "Main")) + parsed.profiles,
            )
        }
    }

    fun saveRegistry(registry: ProfileRegistry) {
        val encoded = PluginEngine.json.encodeToString(ProfileRegistry.serializer(), registry)
        prefs.edit().putString(KEY_REGISTRY, encoded).apply()
    }

    fun loadProfileData(profileId: String): ProfileDataSnapshot {
        val raw = prefs.getString("profile_data_$profileId", null)
        if (raw.isNullOrBlank()) return ProfileDataSnapshot()
        return runCatching {
            PluginEngine.json.decodeFromString<ProfileDataSnapshot>(raw)
        }.getOrDefault(ProfileDataSnapshot())
    }

    fun saveProfileData(profileId: String, data: ProfileDataSnapshot) {
        val encoded = PluginEngine.json.encodeToString(ProfileDataSnapshot.serializer(), data)
        prefs.edit().putString("profile_data_$profileId", encoded).apply()
    }

    companion object {
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_REGISTRY = "profile_registry"
    }
}
