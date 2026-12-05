import com.fizzpod.gradle.plugins.osvscanner.OSVScannerInstallTask
import com.fizzpod.gradle.plugins.osvscanner.OSVScannerResolveVersionTask
import org.cyclonedx.gradle.CyclonedxDirectTask
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.tasks.KotlinJvmCompile

plugins {
    kotlin("jvm") version "2.3.21"
    kotlin("plugin.spring") version "2.3.21" apply false
    id("org.jlleitschuh.gradle.ktlint") version "14.2.0"
    id("com.fizzpod.osv-scanner") version "6.2.3"
    id("org.cyclonedx.bom") version "3.5.1"
}

repositories {
    mavenCentral()
}

val ktlintVersion = "1.8.0"
val ktlintRules = sourceSets.create("ktlintRules")
val ktlintRulesTest = sourceSets.create("ktlintRulesTest")
val ktlintRulesJar = tasks.register<Jar>("ktlintRulesJar") {
    archiveClassifier.set("ktlint-rules")
    from(ktlintRules.output)
}

tasks.named<KotlinJvmCompile>("compileKtlintRulesKotlin") {
    compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}

tasks.named<JavaCompile>(ktlintRules.compileJavaTaskName) {
    options.release.set(17)
}

allprojects {
    pluginManager.withPlugin("org.jlleitschuh.gradle.ktlint") {
        extensions.configure<org.jlleitschuh.gradle.ktlint.KtlintExtension> {
            version.set(ktlintVersion)
        }
        dependencies.add("ktlintRuleset", files(ktlintRulesJar))
    }
}

tasks.register("verifyKotlin") {
    group = "verification"
    description = "Compile, lint, and test the Kotlin applications"
    dependsOn(tasks.named("ktlintCheck"))
    dependsOn(
        subprojects.map {
            "${it.path}:ktlintCheck"
        },
    )
    dependsOn(":command-processor:test", ":api:test", ":outbox-publisher:test")
    dependsOn("checkKotlinComments", "checkKotlinSourceRules", "checkJooqPlainSql", "checkJooqRepositoryMappings", "architectureTest")
}

tasks.cyclonedxDirectBom {
    enabled = false
}

osvScanner {
    version.set("v2.7.0")
    format.set("json")
    flags.set("--no-ignore --all-packages")
    failOn.set("exit")
    sbom.set(
        tasks.cyclonedxBom.flatMap {
            it.jsonOutput
        }
            .map {
                it.asFile.absolutePath
            },
    )
}

val osvScannerDirectory = layout.buildDirectory.dir(
    osvScanner.version.map {
        "osv-scanner/$it"
    },
)

tasks.named<OSVScannerResolveVersionTask>("osvResolveVersion") {
    versionLocation.set(osvScannerDirectory)
}

tasks.named<OSVScannerInstallTask>("osvInstall") {
    osvScannerLocation.set(osvScannerDirectory)
}

tasks.named("osvSbom") {
    dependsOn(tasks.cyclonedxBom)
}

subprojects {
    extra["jackson-bom.version"] = "3.1.7"
    extra["jackson-2-bom.version"] = "2.21.7"
    extra["tomcat.version"] = "11.0.25"
    extra["rabbit-amqp-client.version"] = "5.37.0"

    tasks.named<CyclonedxDirectTask>("cyclonedxDirectBom") {
        includeConfigs = listOf("runtimeClasspath")
    }
}

val plainSqlFixture = sourceSets.create("plainSqlFixture")
val architectureFixture = sourceSets.create("architectureFixture")
val architectureTestSources = sourceSets.create("architectureTest")

dependencies {
    implementation("org.ow2.asm:asm:9.11.1")
    implementation("org.ow2.asm:asm-analysis:9.11.1")
    implementation("org.jetbrains.kotlin:kotlin-compiler-embeddable:2.3.21")
    testImplementation("org.junit.jupiter:junit-jupiter:6.0.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    add(ktlintRules.compileOnlyConfigurationName, "com.pinterest.ktlint:ktlint-ruleset-standard:$ktlintVersion")
    add(ktlintRulesTest.implementationConfigurationName, files(ktlintRulesJar))
    add(ktlintRulesTest.implementationConfigurationName, "com.pinterest.ktlint:ktlint-rule-engine:$ktlintVersion")
    add(ktlintRulesTest.implementationConfigurationName, "com.pinterest.ktlint:ktlint-ruleset-standard:$ktlintVersion")
    add(ktlintRulesTest.runtimeOnlyConfigurationName, "com.pinterest.ktlint:ktlint-cli:$ktlintVersion")
    add(ktlintRulesTest.implementationConfigurationName, "org.junit.jupiter:junit-jupiter:6.0.3")
    add(ktlintRulesTest.runtimeOnlyConfigurationName, "org.junit.platform:junit-platform-launcher")
    add(plainSqlFixture.implementationConfigurationName, "org.jooq:jooq:3.21.7")
    add(plainSqlFixture.implementationConfigurationName, "org.springframework:spring-jdbc:7.0.9")
    add(plainSqlFixture.implementationConfigurationName, "org.postgresql:postgresql:42.7.13")
    add(architectureFixture.implementationConfigurationName, "org.springframework:spring-tx:7.0.9")
    add(architectureFixture.implementationConfigurationName, "org.springframework:spring-context:7.0.9")
    add(architectureFixture.implementationConfigurationName, "org.jooq:jooq:3.21.7")
    add(architectureTestSources.implementationConfigurationName, "com.lemonappdev:konsist:0.18.1")
    add(architectureTestSources.implementationConfigurationName, "com.tngtech.archunit:archunit:1.5.1")
    add(architectureTestSources.implementationConfigurationName, "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.3.21")
    add(architectureTestSources.implementationConfigurationName, "org.junit.jupiter:junit-jupiter:6.0.3")
    add(architectureTestSources.runtimeOnlyConfigurationName, "org.junit.platform:junit-platform-launcher")
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

val testKtlintRules = tasks.register<Test>("testKtlintRules") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Test the repository's Kotlin formatting rules with ktlint"
    useJUnitPlatform()
    testClassesDirs = ktlintRulesTest.output.classesDirs
    classpath = ktlintRulesTest.runtimeClasspath
    inputs.file(layout.projectDirectory.file("../.editorconfig"))
}

tasks.test {
    useJUnitPlatform()
    dependsOn(plainSqlFixture.classesTaskName, testKtlintRules)
    inputs.files(plainSqlFixture.output.classesDirs)
    systemProperty("plainSqlFixture.classes", plainSqlFixture.output.classesDirs.asPath)
    val fixtureJooq = configurations[plainSqlFixture.runtimeClasspathConfigurationName].jooqArtifact()
    inputs.files(fixtureJooq)
    doFirst {
        systemProperty("plainSqlFixture.jooq", fixtureJooq.singleFile)
    }
}

fun Configuration.jooqArtifact(): FileCollection = incoming.artifactView {
    componentFilter {
        it is org.gradle.api.artifacts.component.ModuleComponentIdentifier && it.group == "org.jooq" && it.module == "jooq"
    }
}.files

val checkJooqPlainSql = tasks.register<JavaExec>("checkJooqPlainSql") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Reject plain SQL strings sent through jOOQ, JDBC or Spring JDBC outside PostgresStatements"
    javaLauncher.set(javaToolchains.launcherFor(java.toolchain))
    mainClass.set("com.andrewtinyakov.messenger.checks.CheckJooqPlainSqlKt")
    classpath = sourceSets.main.get().runtimeClasspath
    dependsOn(tasks.test)
}

val checkJooqRepositoryMappings = tasks.register<JavaExec>("checkJooqRepositoryMappings") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Require named jOOQ column reads and private repository row mappers"
    javaLauncher.set(javaToolchains.launcherFor(java.toolchain))
    mainClass.set("com.andrewtinyakov.messenger.checks.CheckJooqRepositoryMappingsKt")
    classpath = sourceSets.main.get().runtimeClasspath
    dependsOn(tasks.test)
}

gradle.projectsEvaluated {
    val applicationSourceSets = subprojects.flatMap { project ->
        project.extensions.getByType<SourceSetContainer>()
            .filter {
                it.name in setOf("main", "test", "sidebarBenchmark")
            }
    }
    val jooqArtifacts = configurations[plainSqlFixture.runtimeClasspathConfigurationName].jooqArtifact()
    val firstPartyClasses = files(
        (applicationSourceSets + sourceSets.main.get() + sourceSets.test.get()).map {
            it.output.classesDirs
        },
    )
    val productionClasses = files(
        applicationSourceSets.filter {
            it.name == "main"
        }
            .map {
                it.output.classesDirs
            },
    )
    val testClasses = files(
        applicationSourceSets.filter {
            it.name != "main"
        }
            .map {
                it.output.classesDirs
            },
    )
    checkJooqPlainSql.configure {
        inputs.files(
            jooqArtifacts,
            firstPartyClasses,
            fileTree("shared/src/generated/java") {
                include("**/*.java")
            },
        )
        doFirst {
            args = listOf(jooqArtifacts.singleFile.absolutePath, rootDir.parentFile.absolutePath) +
                firstPartyClasses.files.filter {
                    it.isDirectory
                }
                    .map {
                        it.absolutePath
                    }
        }
    }

    checkJooqRepositoryMappings.configure {
        inputs.files(jooqArtifacts, productionClasses)
        doFirst {
            args = listOf(jooqArtifacts.singleFile.absolutePath, rootDir.parentFile.absolutePath) +
                productionClasses.files.filter {
                    it.isDirectory
                }
                    .map {
                        it.absolutePath
                    }
        }
    }

    tasks.named<Test>("architectureTest") {
        inputs.files(productionClasses, testClasses, architectureFixture.output.classesDirs)
        doFirst {
            systemProperty("messenger.productionClasses", productionClasses.asPath)
            systemProperty("messenger.testClasses", testClasses.asPath)
            systemProperty("messenger.architectureFixtureClasses", architectureFixture.output.classesDirs.asPath)
        }
    }
}

val repositoryDirectory = layout.projectDirectory.dir("..")
val handwrittenKotlin = repositoryDirectory.asFileTree.matching {
    include("kotlin/**/*.kt", "kotlin/**/*.kts", "tests/sidebar-benchmark/**/*.kt", "tests/sidebar-benchmark/**/*.kts")
    exclude("**/generated/**", "**/.gradle/**", "kotlin/build/**", "kotlin/*/build/**")
}

val checkKotlinIfBraces = tasks.register<JavaExec>("checkKotlinIfBraces") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Require braces on Kotlin if and else branches"
    javaLauncher.set(javaToolchains.launcherFor(java.toolchain))
    mainClass.set("com.andrewtinyakov.messenger.checks.CheckKotlinIfBracesKt")
    classpath = sourceSets.main.get().runtimeClasspath
    inputs.files(handwrittenKotlin)
    workingDir(repositoryDirectory)
    argumentProviders.add(
        CommandLineArgumentProvider {
            handwrittenKotlin.files.map {
                it.relativeTo(repositoryDirectory.asFile).invariantSeparatorsPath
            }.sorted()
        },
    )
}

tasks.named("ktlintCheck") {
    dependsOn(checkKotlinIfBraces)
}

tasks.register<JavaExec>("checkKotlinComments") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Reject comments in handwritten Kotlin source and build scripts"
    javaLauncher.set(javaToolchains.launcherFor(java.toolchain))
    mainClass.set("com.andrewtinyakov.messenger.checks.CheckKotlinCommentsKt")
    classpath = sourceSets.main.get().runtimeClasspath
    dependsOn(tasks.test)
    inputs.files(handwrittenKotlin)
    workingDir(repositoryDirectory)
    argumentProviders.add(
        CommandLineArgumentProvider {
            handwrittenKotlin.files.map {
                it.relativeTo(repositoryDirectory.asFile).invariantSeparatorsPath
            }.sorted()
        },
    )
}

tasks.register<JavaExec>("checkKotlinSourceRules") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Reject combined preconditions, escaped placeholders, value-injected settings and raw string IDs in repositories"
    javaLauncher.set(javaToolchains.launcherFor(java.toolchain))
    mainClass.set("com.andrewtinyakov.messenger.checks.CheckKotlinSourceRulesKt")
    classpath = sourceSets.main.get().runtimeClasspath
    dependsOn(tasks.test)
    inputs.files(handwrittenKotlin)
    workingDir(repositoryDirectory)
    argumentProviders.add(
        CommandLineArgumentProvider {
            handwrittenKotlin.files.map {
                it.relativeTo(repositoryDirectory.asFile).invariantSeparatorsPath
            }.sorted()
        },
    )
}

val applicationKotlin = handwrittenKotlin.matching {
    include("kotlin/*/src/main/**/*.kt", "kotlin/*/src/test/**/*.kt", "tests/sidebar-benchmark/**/*.kt")
}

tasks.register<Test>("architectureTest") {
    group = LifecycleBasePlugin.VERIFICATION_GROUP
    description = "Enforce the Messenger Kotlin package and declaration rules"
    useJUnitPlatform()
    testClassesDirs = architectureTestSources.output.classesDirs
    classpath = architectureTestSources.runtimeClasspath
    val fixtureKotlin = layout.projectDirectory.dir("src/architectureFixture/kotlin")
    inputs.files(applicationKotlin, fixtureKotlin)
    systemProperty("messenger.repository", repositoryDirectory.asFile)
    systemProperty("messenger.architectureFixtureSources", fixtureKotlin.asFile)
    doFirst {
        systemProperty("messenger.architectureFiles", applicationKotlin.asPath)
    }
}
